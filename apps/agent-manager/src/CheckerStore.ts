import {
  AgentKind,
  CheckerAgentChanged,
  CheckerSettings,
  type CheckerSettingsChange,
  EntryId,
  SessionChecker,
  SessionId,
  type StoreError,
  Timestamp,
  Turn,
  WorkstreamId
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Latch, Layer, Option, RcMap, Schema, Semaphore } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ownTransaction } from "./SessionLog.ts"
import { storeFailures } from "./StoreFailure.ts"

// What the checker keeps in the Agent Manager's database (decision-review
// 0003, 0011): its settings, the snapshots of each session's folder at its
// start and at the ends of turns due for a check, and what each checker was given.

/** The checker's settings when the engineer has chosen none: off. */
export const defaultCheckerSettings: CheckerSettings = { enabled: false, rules: "" }

/** The latest turn to check in a session's workstream. */
export const CheckedInterval = Schema.Struct({
  sessionId: SessionId,
  turn: Turn,
  workstreamId: WorkstreamId
})
export type CheckedInterval = typeof CheckedInterval.Type

export const turnPoint = (turn: number) => `turn:${turn}`

/** A session's folder at a point, and how far its log was then. */
export const Snapshot = Schema.Struct({
  /** The tree object, or null when it could not be written. */
  tree: Schema.NullOr(Schema.NonEmptyString),
  logCursor: Schema.Natural
})
export type Snapshot = typeof Snapshot.Type

/** What a checker session checks, and what it was allowed to judge. */
export const CheckerRun = Schema.Struct({
  ...SessionChecker.fields,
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
  reportId: Schema.NullOr(EntryId),
  turn: Schema.NullOr(Turn),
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
    /** Keeps a snapshot at the given point, once. */
    recordSnapshot(
      sessionId: SessionId,
      point: string,
      snapshot: Snapshot
    ): Effect.Effect<boolean, StoreError>
    snapshot(
      sessionId: SessionId,
      point: string
    ): Effect.Effect<Option.Option<Snapshot>, StoreError>
    /** Serialize a session's decision writes with the capture of turn-end evidence. */
    withDecisionWrites<A, E, R>(
      sessionId: SessionId,
      effect: Effect.Effect<A, E, R>
    ): Effect.Effect<A, E, R>
    /** Durable before calling the Coordinator, including when its reply is lost. */
    recordDecisionWrite(interval: CheckedInterval): Effect.Effect<void, StoreError>
    hasDecisionWrites(sessionId: SessionId, throughTurn: number): Effect.Effect<boolean, StoreError>
    /** Keeps the snapshot and makes unprocessed attempts through this turn due at it. */
    recordTurn(
      sessionId: SessionId,
      turn: number,
      snapshot: Snapshot
    ): Effect.Effect<void, StoreError>
    /** The next turn whose previous checker has finished, if there is one. */
    readonly nextPending: Effect.Effect<Option.Option<CheckedInterval>, StoreError>
    clearPending(interval: CheckedInterval): Effect.Effect<void, StoreError>
    clearTurn(sessionId: SessionId, turn: number): Effect.Effect<void, StoreError>
    /** Wake the worker when a turn is due or a checker closes. */
    readonly pendingChanged: Latch.Latch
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
      const pendingChanged = yield* Latch.make()
      const writes = yield* RcMap.make({ lookup: (_id: SessionId) => Semaphore.make(1) })
      const withDecisionWrites = <A, E, R>(sessionId: SessionId, effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const lock = yield* RcMap.get(writes, sessionId)
          return yield* lock.withPermit(effect)
        }).pipe(Effect.scoped)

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
          at: Timestamp
        }),
        Result: Schema.Struct({ point: Schema.String }),
        execute: ({ sessionId, point, tree, logCursor, at }) =>
          sql`
            INSERT INTO checker_snapshots
              (session_id, point, tree, log_cursor, created_at)
            VALUES (${sessionId}, ${point}, ${tree}, ${logCursor}, ${at})
            ON CONFLICT (session_id, point) DO NOTHING
            RETURNING point
          `
      })

      const findSnapshot = SqlSchema.findOneOption({
        Request: Schema.Struct({ sessionId: SessionId, point: Schema.String }),
        Result: Snapshot,
        execute: ({ sessionId, point }) =>
          sql`
            SELECT tree, log_cursor AS "logCursor" FROM checker_snapshots
            WHERE session_id = ${sessionId} AND point = ${point}
          `
      })

      const insertDecisionWrite = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) =>
          // A late write must not share the row that the worker may be clearing.
          sql`
            INSERT INTO decision_turns (session_id, turn, workstream_id)
            VALUES (${sessionId}, ${turn} + EXISTS (
              SELECT 1 FROM checker_snapshots WHERE session_id = ${sessionId}
                AND point = ${turnPoint(turn)}
            ), ${workstreamId})
            ON CONFLICT DO NOTHING
          `
      })

      const SessionTurn = Schema.Struct({ sessionId: SessionId, turn: Turn })
      const findDecisionWrite = SqlSchema.findOneOption({
        Request: SessionTurn,
        Result: Schema.Struct({ found: Schema.Literal(1) }),
        execute: ({ sessionId, turn }) =>
          sql`SELECT 1 AS found FROM decision_turns
            WHERE session_id = ${sessionId} AND turn <= ${turn} AND pending = 0 LIMIT 1`
      })

      const markPending = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) =>
          sql`
            INSERT INTO decision_turns (session_id, turn, workstream_id, pending)
            SELECT DISTINCT session_id, ${turn}, workstream_id, 1 FROM decision_turns
            WHERE session_id = ${sessionId} AND turn <= ${turn} AND pending = 0
            ON CONFLICT (session_id, turn, workstream_id) DO UPDATE SET pending = 1
          `
      })

      const findPending = SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: CheckedInterval,
        execute: () =>
          sql`
            SELECT d.session_id AS "sessionId", d.turn, d.workstream_id AS "workstreamId"
            FROM decision_turns d
            WHERE d.pending = 1 AND NOT EXISTS (
              SELECT 1 FROM checker_runs c JOIN sessions s ON s.id = c.session_id
              WHERE c.reporting_session_id = d.session_id AND c.workstream_id = d.workstream_id
                AND c.checked_turn < d.turn AND s.closed_at IS NULL
            )
            ORDER BY d.turn, d.session_id, d.workstream_id LIMIT 1
          `
      })

      const deletePending = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) =>
          sql`DELETE FROM decision_turns WHERE session_id = ${sessionId} AND turn = ${turn} AND workstream_id = ${workstreamId}`
      })

      const deleteTurn = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) =>
          sql`DELETE FROM decision_turns
            WHERE session_id = ${sessionId} AND turn <= ${turn} AND pending = 0`
      })

      const findRun = SqlSchema.findOneOption({
        Request: SessionId,
        Result: RunRow,
        execute: (sessionId) =>
          sql`
            SELECT report_id AS "reportId", checked_turn AS turn, reporting_session_id AS "reportingSessionId",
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
        function* (sessionId: SessionId, point: string, { tree, logCursor }: Snapshot) {
          const inserted = yield* insertSnapshot({
            sessionId,
            point,
            tree,
            logCursor,
            at: yield* Clock.currentTimeMillis
          })
          return inserted.length > 0
        },
        Effect.catchTags(storeFailures("CheckerStore.recordSnapshot"))
      )

      const snapshot = Effect.fn("CheckerStore.snapshot")(
        function* (sessionId: SessionId, point: string) {
          return yield* findSnapshot({ sessionId, point })
        },
        Effect.catchTags(storeFailures("CheckerStore.snapshot"))
      )

      const run = Effect.fn("CheckerStore.run")(
        function* (sessionId: SessionId) {
          return Option.map(
            yield* findRun(sessionId),
            ({ attached, reportId, turn, ...found }): CheckerRun => ({
              ...found,
              ...(reportId === null ? {} : { reportId }),
              ...(turn === null ? {} : { turn }),
              attached: attached === 1
            })
          )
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

      const recordDecisionWrite = (interval: CheckedInterval) =>
        insertDecisionWrite(interval).pipe(
          Effect.catchTags(storeFailures("CheckerStore.recordDecisionWrite"))
        )

      const hasDecisionWrites = (sessionId: SessionId, turn: number) =>
        findDecisionWrite({ sessionId, turn }).pipe(
          Effect.map(Option.isSome),
          Effect.catchTags(storeFailures("CheckerStore.hasDecisionWrites"))
        )

      const recordTurn = Effect.fn("CheckerStore.recordTurn")(
        function* (sessionId: SessionId, turn: number, atEnd: Snapshot) {
          yield* recordSnapshot(sessionId, turnPoint(turn), atEnd)
          yield* markPending({ sessionId, turn })
          yield* deleteTurn({ sessionId, turn })
        },
        committed,
        Effect.andThen(pendingChanged.open),
        Effect.catchTags(storeFailures("CheckerStore.recordTurn"))
      )

      const nextPending = findPending(undefined).pipe(
        Effect.catchTags(storeFailures("CheckerStore.nextPending"))
      )

      const clearPending = (interval: CheckedInterval) =>
        deletePending(interval).pipe(Effect.catchTags(storeFailures("CheckerStore.clearPending")))

      const clearTurn = (sessionId: SessionId, turn: number) =>
        deleteTurn({ sessionId, turn }).pipe(
          Effect.catchTags(storeFailures("CheckerStore.clearTurn"))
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
        withDecisionWrites,
        recordDecisionWrite,
        hasDecisionWrites,
        recordTurn,
        nextPending,
        pendingChanged,
        clearTurn,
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
