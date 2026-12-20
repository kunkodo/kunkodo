import {
  AgentKind,
  CheckerAgentChanged,
  CheckerSettings,
  type CheckerSettingsChange,
  Entry,
  EntryId,
  SessionId,
  type StoreError,
  Timestamp,
  WorkstreamId
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ownTransaction } from "./SessionLog.ts"
import { storeFailures } from "./StoreFailure.ts"

// What the checker keeps in the Agent Manager's database (decision-review
// 0003, 0011): its settings, the snapshots of each session's folder at its
// start and at each report, and what each checker session was given.

/** The checker's settings when the engineer has chosen none: off. */
export const defaultCheckerSettings: CheckerSettings = { enabled: false, rules: "" }

/** Where in a session a snapshot was taken: its start, or a report it wrote. */
export type SnapshotPoint = "start" | EntryId

/** A session's folder at a point, and how far its log was then. */
export const Snapshot = Schema.Struct({
  /** The tree object, or null when it could not be written. */
  tree: Schema.NullOr(Schema.NonEmptyString),
  logCursor: Schema.Natural
})
export type Snapshot = typeof Snapshot.Type

/** What a checker session checks, and what it was allowed to judge. */
export const CheckerRun = Schema.Struct({
  reportId: EntryId,
  reportingSessionId: SessionId,
  workstreamId: WorkstreamId,
  /** In log order: the decisions `write_check` may give a result for, each once. */
  decisionIds: Schema.Array(EntryId),
  /** Whether the Coordinator has attached it to the workstream as a checker. */
  attached: Schema.Boolean,
  /** The check it wrote, once it has. */
  checkId: Schema.NullOr(EntryId)
})
export type CheckerRun = typeof CheckerRun.Type

export const SettingsRow = Schema.Struct({
  enabled: Schema.Literals([0, 1]),
  agent: Schema.NullOr(AgentKind),
  model: Schema.NullOr(Schema.NonEmptyString),
  rules: Schema.String
})

const toSettings = ({ enabled, agent, model, rules }: typeof SettingsRow.Type) =>
  Schema.decodeEffect(CheckerSettings)({
    enabled: enabled === 1,
    ...(agent === null ? {} : { agent }),
    ...(model === null ? {} : { model }),
    rules
  })

const RunRow = Schema.Struct({
  reportId: EntryId,
  reportingSessionId: SessionId,
  workstreamId: WorkstreamId,
  decisionIds: Schema.fromJsonString(Schema.Array(EntryId)),
  attached: Schema.Literals([0, 1]),
  checkId: Schema.NullOr(EntryId)
})

export class CheckerStore extends Context.Service<
  CheckerStore,
  {
    /** The engineer's settings, or the defaults when they chose none. */
    readonly settings: Effect.Effect<CheckerSettings, StoreError>
    /**
     * Changes what is given, keeps the rest, and returns what is stored. A
     * model with an `expectedAgent` other than the stored agent is refused,
     * read in the same transaction as the write.
     */
    setSettings(
      change: CheckerSettingsChange
    ): Effect.Effect<CheckerSettings, CheckerAgentChanged | StoreError>
    /**
     * Keeps a snapshot, once per session and point. Returns false when there
     * was one already, as for a report that a retried call wrote again. With
     * `pending`, the report is due a checker, until `clearPending`: a crash
     * in between leaves it for the next start (`pendingReports`).
     */
    recordSnapshot(
      sessionId: SessionId,
      point: SnapshotPoint,
      snapshot: Snapshot,
      pending?: Entry
    ): Effect.Effect<boolean, StoreError>
    /** The reports due a checker whose session was not made, oldest first. */
    readonly pendingReports: Effect.Effect<
      ReadonlyArray<{ readonly sessionId: SessionId; readonly report: Entry }>,
      StoreError
    >
    /** The report has its checker, or the engineer was told why not. */
    clearPending(sessionId: SessionId, reportId: EntryId): Effect.Effect<void, StoreError>
    snapshot(
      sessionId: SessionId,
      point: SnapshotPoint
    ): Effect.Effect<Option.Option<Snapshot>, StoreError>
    /** What the session checks, if it is a checker. */
    run(sessionId: SessionId): Effect.Effect<Option.Option<CheckerRun>, StoreError>
    /** Records that the Coordinator has attached the checker session. */
    markAttached(sessionId: SessionId): Effect.Effect<void, StoreError>
    /** Records the check that the checker session wrote. The first one stays. */
    markChecked(sessionId: SessionId, checkId: EntryId): Effect.Effect<void, StoreError>
    /** The checker sessions that are still open, oldest first. */
    readonly openRuns: Effect.Effect<ReadonlyArray<SessionId>, StoreError>
  }
>()("kunkodo/agent-manager/CheckerStore") {
  static readonly layer = Layer.effect(
    CheckerStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const committed = ownTransaction(sql)

      const findSettings = SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: SettingsRow,
        execute: () => sql`SELECT enabled, agent, model, rules FROM checker_settings WHERE id = 1`
      })

      const upsertSettings = SqlSchema.void({
        Request: Schema.Struct({ ...SettingsRow.fields, at: Timestamp }),
        execute: ({ enabled, agent, model, rules, at }) =>
          sql`
            INSERT INTO checker_settings (id, enabled, agent, model, rules, updated_at)
            VALUES (1, ${enabled}, ${agent}, ${model}, ${rules}, ${at})
            ON CONFLICT (id) DO UPDATE SET
              enabled = excluded.enabled, agent = excluded.agent, model = excluded.model,
              rules = excluded.rules, updated_at = excluded.updated_at
          `
      })

      const insertSnapshot = SqlSchema.findAll({
        Request: Schema.Struct({
          sessionId: SessionId,
          point: Schema.String,
          tree: Schema.NullOr(Schema.String),
          logCursor: Schema.Natural,
          pending: Schema.NullOr(Schema.fromJsonString(Entry)),
          at: Timestamp
        }),
        Result: Schema.Struct({ point: Schema.String }),
        execute: ({ sessionId, point, tree, logCursor, pending, at }) =>
          sql`
            INSERT INTO report_snapshots
              (session_id, point, tree, log_cursor, pending_report, created_at)
            VALUES (${sessionId}, ${point}, ${tree}, ${logCursor}, ${pending}, ${at})
            ON CONFLICT (session_id, point) DO NOTHING
            RETURNING point
          `
      })

      const findSnapshot = SqlSchema.findOneOption({
        Request: Schema.Struct({ sessionId: SessionId, point: Schema.String }),
        Result: Snapshot,
        execute: ({ sessionId, point }) =>
          sql`
            SELECT tree, log_cursor AS "logCursor" FROM report_snapshots
            WHERE session_id = ${sessionId} AND point = ${point}
          `
      })

      // Decoded one by one, so that one that cannot be read does not hide the rest.
      const findPending = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ sessionId: SessionId, report: Schema.String }),
        execute: () =>
          sql`
            SELECT session_id AS "sessionId", pending_report AS report FROM report_snapshots
            WHERE pending_report IS NOT NULL ORDER BY created_at
          `
      })

      const updateCleared = SqlSchema.void({
        Request: Schema.Struct({ sessionId: SessionId, point: Schema.String }),
        execute: ({ sessionId, point }) =>
          sql`
            UPDATE report_snapshots SET pending_report = NULL
            WHERE session_id = ${sessionId} AND point = ${point}
          `
      })

      const findRun = SqlSchema.findOneOption({
        Request: SessionId,
        Result: RunRow,
        execute: (sessionId) =>
          sql`
            SELECT report_id AS "reportId", reporting_session_id AS "reportingSessionId",
                   workstream_id AS "workstreamId", decision_ids AS "decisionIds",
                   attached, check_id AS "checkId"
            FROM checker_runs WHERE session_id = ${sessionId}
          `
      })

      const updateChecked = SqlSchema.void({
        Request: Schema.Struct({ sessionId: SessionId, checkId: EntryId }),
        execute: ({ sessionId, checkId }) =>
          sql`
            UPDATE checker_runs SET check_id = COALESCE(check_id, ${checkId})
            WHERE session_id = ${sessionId}
          `
      })

      const updateAttached = SqlSchema.void({
        Request: SessionId,
        execute: (sessionId) =>
          sql`UPDATE checker_runs SET attached = 1 WHERE session_id = ${sessionId}`
      })

      const findOpen = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ id: SessionId }),
        execute: () =>
          sql`
            SELECT s.id FROM checker_runs c JOIN sessions s ON s.id = c.session_id
            WHERE s.closed_at IS NULL ORDER BY s.created_at, s.id
          `
      })

      const readSettings = Effect.gen(function* () {
        const row = yield* findSettings(undefined)
        return Option.isNone(row) ? defaultCheckerSettings : yield* toSettings(row.value)
      })

      const settings = readSettings.pipe(
        Effect.catchTags(storeFailures("CheckerStore.settings")),
        Effect.withSpan("CheckerStore.settings")
      )

      const setSettings = Effect.fn("CheckerStore.setSettings")(
        function* (change: CheckerSettingsChange) {
          const before = yield* readSettings
          if (
            change.expectedAgent !== undefined &&
            change.agent === undefined &&
            before.agent !== change.expectedAgent
          )
            return yield* new CheckerAgentChanged(
              before.agent === undefined ? {} : { agent: before.agent }
            )
          const agent = change.agent === undefined ? before.agent : change.agent
          const model = change.model === undefined ? before.model : change.model
          const next = yield* Schema.decodeEffect(CheckerSettings)({
            enabled: change.enabled ?? before.enabled,
            ...(agent === null || agent === undefined ? {} : { agent }),
            ...(model === null || model === undefined ? {} : { model }),
            rules: change.rules ?? before.rules
          })
          yield* upsertSettings({
            enabled: next.enabled ? 1 : 0,
            agent: next.agent ?? null,
            model: next.model ?? null,
            rules: next.rules,
            at: yield* Clock.currentTimeMillis
          })
          return yield* readSettings
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.setSettings"))
      )

      const recordSnapshot = Effect.fn("CheckerStore.recordSnapshot")(
        function* (
          sessionId: SessionId,
          point: SnapshotPoint,
          { tree, logCursor }: Snapshot,
          pending?: Entry
        ) {
          const inserted = yield* insertSnapshot({
            sessionId,
            point,
            tree,
            logCursor,
            pending: pending ?? null,
            at: yield* Clock.currentTimeMillis
          })
          return inserted.length > 0
        },
        Effect.catchTags(storeFailures("CheckerStore.recordSnapshot"))
      )

      const snapshot = Effect.fn("CheckerStore.snapshot")(
        function* (sessionId: SessionId, point: SnapshotPoint) {
          return yield* findSnapshot({ sessionId, point })
        },
        Effect.catchTags(storeFailures("CheckerStore.snapshot"))
      )

      const run = Effect.fn("CheckerStore.run")(
        function* (sessionId: SessionId) {
          return Option.map(yield* findRun(sessionId), ({ attached, ...found }): CheckerRun => ({
            ...found,
            attached: attached === 1
          }))
        },
        Effect.catchTags(storeFailures("CheckerStore.run"))
      )

      const markAttached = Effect.fn("CheckerStore.markAttached")(
        function* (sessionId: SessionId) {
          yield* updateAttached(sessionId)
        },
        Effect.catchTags(storeFailures("CheckerStore.markAttached"))
      )

      const markChecked = Effect.fn("CheckerStore.markChecked")(
        function* (sessionId: SessionId, checkId: EntryId) {
          yield* updateChecked({ sessionId, checkId })
        },
        Effect.catchTags(storeFailures("CheckerStore.markChecked"))
      )

      const pendingReports = findPending(undefined).pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(rows, ({ sessionId, report }) =>
            Schema.decodeEffect(Schema.fromJsonString(Entry))(report).pipe(
              Effect.map((decoded) => [{ sessionId, report: decoded }]),
              Effect.catchTag("SchemaError", () =>
                Effect.logError(
                  `A report due a checker in session ${sessionId} could not be read`
                ).pipe(Effect.as([]))
              )
            )
          )
        ),
        Effect.map((found) => found.flat()),
        Effect.catchTags(storeFailures("CheckerStore.pendingReports")),
        Effect.withSpan("CheckerStore.pendingReports")
      )

      const clearPending = Effect.fn("CheckerStore.clearPending")(
        function* (sessionId: SessionId, reportId: EntryId) {
          yield* updateCleared({ sessionId, point: reportId })
        },
        Effect.catchTags(storeFailures("CheckerStore.clearPending"))
      )

      const openRuns = findOpen(undefined).pipe(
        Effect.map((rows) => rows.map(({ id }) => id)),
        Effect.catchTags(storeFailures("CheckerStore.openRuns")),
        Effect.withSpan("CheckerStore.openRuns")
      )

      return CheckerStore.of({
        settings,
        setSettings,
        recordSnapshot,
        pendingReports,
        clearPending,
        snapshot,
        run,
        markAttached,
        markChecked,
        openRuns
      })
    })
  )
}
