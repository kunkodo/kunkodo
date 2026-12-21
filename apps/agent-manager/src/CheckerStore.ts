import {
  AgentKind,
  CheckerAgentChanged,
  CheckerSettings,
  type CheckerSettingsChange,
  EntryId,
  EvidenceEntryInput,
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
import { StaleNotice, Touch } from "./StaleOverlap.ts"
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
  /** The commit, "" for an unborn branch, or null for older/missing captures. */
  head: Schema.NullOr(Schema.String),
  logCursor: Schema.Natural
})
export type Snapshot = typeof Snapshot.Type

const PendingEvidence = Schema.Struct({
  ...CheckedInterval.fields,
  late: Schema.Literals([0, 1]),
  rebuilt: Schema.Literals([0, 1]),
  payload: Schema.NullOr(Schema.fromJsonString(EvidenceEntryInput))
})
export type PendingEvidence = typeof PendingEvidence.Type

/** A session's turn boundary. */
export const SessionTurn = Schema.Struct({ sessionId: SessionId, turn: Turn })
export type SessionTurn = typeof SessionTurn.Type

/** What a scan of a boundary found: the approved decisions it touched (0003). */
export interface StaleFound {
  readonly workstreamId: WorkstreamId
  readonly notice: StaleNotice
  readonly touches: ReadonlyArray<Touch>
  /** Whether the checker is on, so that the turn is due for a check. */
  readonly check: boolean
}

/** A notice waiting for the session's next prompt. */
export interface PendingNotice {
  readonly turn: number
  readonly workstreamId: WorkstreamId
  readonly notice: StaleNotice
}

/** What a checker session checks, and what it was allowed to judge. */
export const CheckerRun = Schema.Struct({
  ...SessionChecker.fields,
  /** In log order: the decisions `write_check` may give a result for, each once. */
  decisionIds: Schema.Array(EntryId),
  /** The approved decisions `write_check` may give a stale verdict on, each once. */
  staleIds: Schema.Array(EntryId),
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
  ...SessionChecker.fields,
  decisionIds: Schema.fromJsonString(Schema.Array(EntryId)),
  staleIds: Schema.fromJsonString(Schema.Array(EntryId)),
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
    /**
     * Keeps the snapshot and makes unprocessed attempts through this turn due
     * at it. The boundary waits for its stale scan, which a check of the
     * session through this turn waits for in turn.
     */
    recordTurn(
      sessionId: SessionId,
      turn: number,
      snapshot: Snapshot,
      check?: boolean
    ): Effect.Effect<void, StoreError>
    /** The next turn whose previous checker has finished, if there is one. */
    readonly nextPending: Effect.Effect<Option.Option<CheckedInterval>, StoreError>
    clearPending(interval: CheckedInterval): Effect.Effect<void, StoreError>
    readonly nextEvidence: Effect.Effect<Option.Option<PendingEvidence>, StoreError>
    readonly evidenceChanged: Latch.Latch
    /** A null payload reserves the one rebuild after a definite refusal. */
    saveEvidence(
      interval: CheckedInterval,
      payload: EvidenceEntryInput | null
    ): Effect.Effect<void, StoreError>
    clearEvidence(interval: CheckedInterval): Effect.Effect<void, StoreError>
    /** Wake the worker when a turn is due or a checker closes. */
    readonly pendingChanged: Latch.Latch
    /** The earliest boundary waiting for its stale scan. */
    readonly nextScan: Effect.Effect<Option.Option<SessionTurn>, StoreError>
    readonly scanChanged: Latch.Latch
    /**
     * Ends a boundary's scan, keeping what it found in the same transaction:
     * the notice, and with the checker on, the touches and the turn due for
     * a check.
     */
    finishScan(scan: SessionTurn, found?: StaleFound): Effect.Effect<void, StoreError>
    /**
     * The approved decisions the session's turns after one and through
     * another touched in a workstream, each once with every file, in turn order.
     */
    touches(
      interval: CheckedInterval,
      afterTurn: number
    ): Effect.Effect<ReadonlyArray<Touch>, StoreError>
    /** The notices the session's next prompt carries, by turn. */
    notices(sessionId: SessionId): Effect.Effect<ReadonlyArray<PendingNotice>, StoreError>
    /** Drops the notices that a prompt carried to the agent. */
    clearNotices(
      sessionId: SessionId,
      given: ReadonlyArray<Pick<PendingNotice, "turn" | "workstreamId">>
    ): Effect.Effect<void, StoreError>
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
      const scanChanged = yield* Latch.make()
      const evidenceChanged = yield* Latch.make()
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
          head: Snapshot.fields.head,
          logCursor: Schema.Natural,
          at: Timestamp
        }),
        Result: Schema.Struct({ point: Schema.String }),
        execute: ({ sessionId, point, tree, head, logCursor, at }) =>
          sql`
            INSERT INTO checker_snapshots
              (session_id, point, tree, head, log_cursor, created_at)
            VALUES (${sessionId}, ${point}, ${tree}, ${head}, ${logCursor}, ${at})
            ON CONFLICT (session_id, point) DO NOTHING
            RETURNING point
          `
      })

      const findSnapshot = SqlSchema.findOneOption({
        Request: Schema.Struct({ sessionId: SessionId, point: Schema.String }),
        Result: Snapshot,
        execute: ({ sessionId, point }) =>
          sql`
            SELECT tree, head, log_cursor AS "logCursor" FROM checker_snapshots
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

      const insertEvidenceAttempt = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) =>
          sql`
            INSERT INTO evidence_pending (session_id, turn, workstream_id, late)
            SELECT ${sessionId}, ${turn} + late, ${workstreamId}, late FROM (
              SELECT EXISTS (
                SELECT 1 FROM checker_snapshots WHERE session_id = ${sessionId}
                  AND point = ${turnPoint(turn)}
              ) AS late
            ) WHERE true
            ON CONFLICT (session_id, turn, workstream_id)
            DO UPDATE SET late = MAX(late, excluded.late)
          `
      })

      const findEvidence = SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: PendingEvidence,
        execute: () => sql`
          SELECT e.session_id AS "sessionId", e.turn, e.workstream_id AS "workstreamId",
                 e.late, e.rebuilt, e.payload
          FROM evidence_pending e JOIN checker_snapshots s
            ON s.session_id = e.session_id AND s.point = 'turn:' || e.turn
          ORDER BY e.turn, e.session_id, e.workstream_id LIMIT 1
        `
      })

      const updateEvidence = SqlSchema.void({
        Request: Schema.Struct({
          ...CheckedInterval.fields,
          payload: PendingEvidence.fields.payload
        }),
        execute: ({ sessionId, turn, workstreamId, payload }) => sql`
          UPDATE evidence_pending
          SET payload = ${payload}, rebuilt = MAX(rebuilt, ${payload === null ? 1 : 0})
          WHERE session_id = ${sessionId} AND turn = ${turn} AND workstream_id = ${workstreamId}
        `
      })

      const deleteEvidence = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) => sql`
          DELETE FROM evidence_pending
          WHERE session_id = ${sessionId} AND turn = ${turn} AND workstream_id = ${workstreamId}
        `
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
            ) AND NOT EXISTS (
              SELECT 1 FROM stale_scans x WHERE x.session_id = d.session_id AND x.turn <= d.turn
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

      const insertScan = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) =>
          sql`INSERT INTO stale_scans (session_id, turn) VALUES (${sessionId}, ${turn})
            ON CONFLICT DO NOTHING`
      })

      const findScan = SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: SessionTurn,
        execute: () => sql`
          SELECT session_id AS "sessionId", turn FROM stale_scans
          ORDER BY turn, session_id LIMIT 1
        `
      })

      const deleteScan = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) =>
          sql`DELETE FROM stale_scans WHERE session_id = ${sessionId} AND turn = ${turn}`
      })

      const insertNotice = SqlSchema.void({
        Request: Schema.Struct({
          ...CheckedInterval.fields,
          notice: Schema.fromJsonString(StaleNotice)
        }),
        execute: ({ sessionId, turn, workstreamId, notice }) => sql`
          INSERT INTO stale_notices (session_id, turn, workstream_id, notice)
          VALUES (${sessionId}, ${turn}, ${workstreamId}, ${notice})
          ON CONFLICT DO NOTHING
        `
      })

      const NoticeRow = Schema.Struct({
        turn: Turn,
        workstreamId: WorkstreamId,
        notice: Schema.fromJsonString(StaleNotice)
      })
      const findNotices = SqlSchema.findAll({
        Request: SessionId,
        Result: NoticeRow,
        execute: (sessionId) => sql`
          SELECT turn, workstream_id AS "workstreamId", notice FROM stale_notices
          WHERE session_id = ${sessionId} ORDER BY turn, workstream_id
        `
      })

      const deleteNotice = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) => sql`
          DELETE FROM stale_notices
          WHERE session_id = ${sessionId} AND turn = ${turn} AND workstream_id = ${workstreamId}
        `
      })

      const insertTouches = SqlSchema.void({
        Request: Schema.Struct({
          ...CheckedInterval.fields,
          decisions: Schema.fromJsonString(Schema.Array(Touch))
        }),
        execute: ({ sessionId, turn, workstreamId, decisions }) => sql`
          INSERT INTO stale_touches (session_id, turn, workstream_id, decisions)
          VALUES (${sessionId}, ${turn}, ${workstreamId}, ${decisions})
          ON CONFLICT DO NOTHING
        `
      })

      const findTouches = SqlSchema.findAll({
        Request: Schema.Struct({ ...CheckedInterval.fields, afterTurn: Schema.Natural }),
        Result: Schema.Struct({ decisions: Schema.fromJsonString(Schema.Array(Touch)) }),
        execute: ({ sessionId, turn, workstreamId, afterTurn }) => sql`
          SELECT decisions FROM stale_touches
          WHERE session_id = ${sessionId} AND workstream_id = ${workstreamId}
            AND turn > ${afterTurn} AND turn <= ${turn}
          ORDER BY turn
        `
      })

      const insertDue = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) => sql`
          INSERT INTO decision_turns (session_id, turn, workstream_id, pending)
          VALUES (${sessionId}, ${turn}, ${workstreamId}, 1)
          ON CONFLICT (session_id, turn, workstream_id) DO UPDATE SET pending = 1
        `
      })

      const findRun = SqlSchema.findOneOption({
        Request: SessionId,
        Result: RunRow,
        execute: (sessionId) =>
          sql`
            SELECT checked_turn AS turn, reporting_session_id AS "reportingSessionId",
                   workstream_id AS "workstreamId", decision_ids AS "decisionIds",
                   stale_ids AS "staleIds", attached, check_id AS "checkId"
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
        function* (sessionId: SessionId, point: string, { tree, head, logCursor }: Snapshot) {
          const inserted = yield* insertSnapshot({
            sessionId,
            point,
            tree,
            head,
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

      const recordDecisionWrite = Effect.fn("CheckerStore.recordDecisionWrite")(
        function* (interval: CheckedInterval) {
          yield* insertDecisionWrite(interval)
          yield* insertEvidenceAttempt(interval)
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.recordDecisionWrite"))
      )

      const recordTurn = Effect.fn("CheckerStore.recordTurn")(
        function* (sessionId: SessionId, turn: number, atEnd: Snapshot, check = true) {
          if (!(yield* recordSnapshot(sessionId, turnPoint(turn), atEnd))) return
          if (check) yield* markPending({ sessionId, turn })
          yield* deleteTurn({ sessionId, turn })
          yield* insertScan({ sessionId, turn })
        },
        committed,
        Effect.andThen(pendingChanged.open),
        Effect.andThen(evidenceChanged.open),
        Effect.andThen(scanChanged.open),
        Effect.catchTags(storeFailures("CheckerStore.recordTurn"))
      )

      const finishScan = Effect.fn("CheckerStore.finishScan")(
        function* (scan: SessionTurn, found?: StaleFound) {
          yield* deleteScan(scan)
          if (found === undefined) return
          const interval = { ...scan, workstreamId: found.workstreamId }
          yield* insertNotice({ ...interval, notice: found.notice })
          if (!found.check) return
          yield* insertTouches({ ...interval, decisions: found.touches })
          yield* insertDue(interval)
        },
        committed,
        Effect.andThen(pendingChanged.open),
        Effect.catchTags(storeFailures("CheckerStore.finishScan"))
      )

      const touches = Effect.fn("CheckerStore.touches")(
        function* (interval: CheckedInterval, afterTurn: number) {
          const merged = new Map<EntryId, Set<string>>()
          for (const { decisions } of yield* findTouches({ ...interval, afterTurn }))
            for (const { decisionId, files } of decisions) {
              const known = merged.get(decisionId) ?? new Set()
              for (const file of files) known.add(file)
              merged.set(decisionId, known)
            }
          return [...merged].map(([decisionId, files]) => ({ decisionId, files: [...files] }))
        },
        Effect.catchTags(storeFailures("CheckerStore.touches"))
      )

      const clearNotices = Effect.fn("CheckerStore.clearNotices")(
        function* (
          sessionId: SessionId,
          given: ReadonlyArray<Pick<PendingNotice, "turn" | "workstreamId">>
        ) {
          for (const { turn, workstreamId } of given)
            yield* deleteNotice({ sessionId, turn, workstreamId })
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.clearNotices"))
      )

      const nextPending = findPending(undefined).pipe(
        Effect.catchTags(storeFailures("CheckerStore.nextPending"))
      )

      const clearPending = (interval: CheckedInterval) =>
        deletePending(interval).pipe(Effect.catchTags(storeFailures("CheckerStore.clearPending")))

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
        recordTurn,
        nextPending,
        pendingChanged,
        nextScan: findScan(undefined).pipe(
          Effect.catchTags(storeFailures("CheckerStore.nextScan"))
        ),
        scanChanged,
        finishScan,
        touches,
        notices: (sessionId) =>
          findNotices(sessionId).pipe(Effect.catchTags(storeFailures("CheckerStore.notices"))),
        clearNotices,
        nextEvidence: findEvidence(undefined).pipe(
          Effect.catchTags(storeFailures("CheckerStore.nextEvidence"))
        ),
        evidenceChanged,
        saveEvidence: (interval, payload) =>
          updateEvidence({ ...interval, payload }).pipe(
            Effect.catchTags(storeFailures("CheckerStore.saveEvidence"))
          ),
        clearEvidence: (interval) =>
          deleteEvidence(interval).pipe(
            Effect.catchTags(storeFailures("CheckerStore.clearEvidence"))
          ),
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
