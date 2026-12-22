import {
  AgentKind,
  anyJiraSite,
  canonicalItemUrl,
  forgeItemRefOf,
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
import { RemoteRefs } from "./PushPointers.ts"
import { PointerAction } from "./PointerActions.ts"
import { ownTransaction } from "./SessionLog.ts"
import { type StaleTouch, TouchKey } from "./StaleOverlap.ts"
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

const StoredRefs = Schema.fromJsonString(RemoteRefs)

const PendingPointers = Schema.Struct({
  ...SessionTurn.fields,
  workstreamId: Schema.NullOr(WorkstreamId),
  actions: Schema.fromJsonString(Schema.NonEmptyArray(PointerAction)),
  next: Schema.Natural
})
export type PendingPointers = typeof PendingPointers.Type

/**
 * A turn due for a check, and whether it has decision writes of its own, or
 * only touches of approved decisions (0010): a check of touches alone gives
 * the checker no decisions of the session's.
 */
export interface DueCheck extends CheckedInterval {
  readonly own: boolean
}

/** Each session's first item, in the order given. */
const firstOfEach = <T extends { readonly sessionId: SessionId }>(rows: ReadonlyArray<T>) => {
  const seen = new Set<SessionId>()
  return rows.filter(({ sessionId }) => !seen.has(sessionId) && (seen.add(sessionId), true))
}

/** A touch kept for the session's next prompt or its checker, by its key. */
export type NoticeKey = TouchKey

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
    savePushBaseline(turn: SessionTurn, refs: RemoteRefs): Effect.Effect<void, StoreError>
    pushBaseline(turn: SessionTurn): Effect.Effect<RemoteRefs | null, StoreError>
    /** Serialize a session's decision writes with the capture of turn-end evidence. */
    withDecisionWrites<A, E, R>(
      sessionId: SessionId,
      effect: Effect.Effect<A, E, R>
    ): Effect.Effect<A, E, R>
    /** Durable before calling the Coordinator, including when its reply is lost. */
    recordWorkflowDecision(
      interval: CheckedInterval,
      decisionId: EntryId
    ): Effect.Effect<void, StoreError>
    recordDecisionWrite(interval: CheckedInterval): Effect.Effect<void, StoreError>
    /**
     * Keeps the snapshot and makes unprocessed attempts through this turn due
     * at it. In the same transaction, with no other call: keeps the boundary
     * of each workstream the turn's decisions are due in, with the files it
     * `changed`, and the touches of earlier such boundaries of the project
     * among those files (evidence-pointers-jira 0010). With `check`, the
     * checker's setting at this boundary, each workstream touched has the
     * turn due for a check.
     */
    recordTurn(
      sessionId: SessionId,
      turn: number,
      snapshot: Snapshot,
      check?: boolean,
      changed?: ReadonlySet<string>,
      pointers?: readonly PointerAction[]
    ): Effect.Effect<void, StoreError>
    /**
     * The checks due now, each session's first, oldest turn first: a turn
     * whose previous checker in its workstream has finished, and whose
     * touches no longer wait for the evidence they touched.
     */
    readonly duePending: Effect.Effect<ReadonlyArray<DueCheck>, StoreError>
    /** The first of them, if there is one. */
    readonly nextPending: Effect.Effect<Option.Option<CheckedInterval>, StoreError>
    clearPending(interval: CheckedInterval): Effect.Effect<void, StoreError>
    /** The evidence due now, each session's first, oldest turn first. */
    readonly dueEvidence: Effect.Effect<ReadonlyArray<PendingEvidence>, StoreError>
    /** The first of it, if there is any. */
    readonly nextEvidence: Effect.Effect<Option.Option<PendingEvidence>, StoreError>
    readonly evidenceChanged: Latch.Latch
    readonly duePointers: Effect.Effect<ReadonlyArray<PendingPointers>, StoreError>
    readonly pointersChanged: Latch.Latch
    bindPointers(turn: SessionTurn, workstreamId: WorkstreamId): Effect.Effect<void, StoreError>
    advancePointers(turn: SessionTurn): Effect.Effect<void, StoreError>
    clearPointers(turn: SessionTurn): Effect.Effect<void, StoreError>
    /** A null payload reserves the one rebuild after a definite refusal. */
    saveEvidence(
      interval: CheckedInterval,
      payload: EvidenceEntryInput | null
    ): Effect.Effect<void, StoreError>
    clearEvidence(interval: CheckedInterval): Effect.Effect<void, StoreError>
    /** Wake the worker when a turn is due or a checker closes. */
    readonly pendingChanged: Latch.Latch
    /**
     * The touches of the session's turns through one in a workstream that no
     * written check has judged yet, in turn order: what its checker is given
     * (0010).
     */
    touches(interval: CheckedInterval): Effect.Effect<ReadonlyArray<StaleTouch>, StoreError>
    /** The touches the session's next prompt has yet to be told of (0011). */
    notices(sessionId: SessionId): Effect.Effect<ReadonlyArray<StaleTouch>, StoreError>
    /** Marks touches judged that a checker found nothing in force for. */
    markJudged(
      sessionId: SessionId,
      touches: ReadonlyArray<TouchKey>
    ): Effect.Effect<void, StoreError>
    /** Marks touches told, once a prompt carried them, or found nothing to tell. */
    clearNotices(
      sessionId: SessionId,
      told: ReadonlyArray<NoticeKey>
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
      const evidenceChanged = yield* Latch.make()
      const pointersChanged = yield* Latch.make()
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

      const upsertPushBaseline = SqlSchema.void({
        Request: Schema.Struct({ ...SessionTurn.fields, refs: StoredRefs }),
        execute: ({ sessionId, turn, refs }) => sql`
          INSERT INTO pointer_baselines (session_id, turn, refs)
          VALUES (${sessionId}, ${turn}, ${refs})
          ON CONFLICT(session_id) DO UPDATE SET turn = excluded.turn, refs = excluded.refs
        `
      })
      const findPushBaseline = SqlSchema.findOneOption({
        Request: SessionTurn,
        Result: Schema.Struct({ refs: StoredRefs }),
        execute: ({ sessionId, turn }) => sql`
          SELECT refs FROM pointer_baselines WHERE session_id = ${sessionId} AND turn = ${turn}
        `
      })
      const deletePushBaseline = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) => sql`
          DELETE FROM pointer_baselines WHERE session_id = ${sessionId} AND turn <= ${turn}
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

      const insertPointers = SqlSchema.void({
        Request: Schema.Struct({
          ...SessionTurn.fields,
          actions: PendingPointers.fields.actions
        }),
        execute: ({ sessionId, turn, actions }) => sql`
          INSERT INTO pointer_pending (session_id, turn, actions)
          VALUES (${sessionId}, ${turn}, ${actions})
        `
      })
      const recordWorkflowComment = SqlSchema.void({
        Request: Schema.Struct({
          ...SessionTurn.fields,
          itemUrl: Schema.String,
          pointerNo: Schema.Natural,
          at: Schema.Finite
        }),
        execute: ({ sessionId, turn, itemUrl, pointerNo, at }) => sql`
          INSERT INTO workflow_agent_comments
            (workflow_id, workstream_id, session_id, turn, pointer_no, item_url, started_at, recorded_at)
          SELECT json_extract(r.value, '$.workflowId'), json_extract(r.value, '$.workstreamId'),
            ${sessionId}, ${turn}, ${pointerNo}, ${itemUrl},
            COALESCE((SELECT MAX(dispatched_at) FROM prompts WHERE session_id = ${sessionId}), ${at}),
            ${at}
          FROM sessions s JOIN workflow_runs r ON r.id = json_extract(s.workflow_origin, '$.runId')
          WHERE s.id = ${sessionId}
          ON CONFLICT DO NOTHING
        `
      })
      const findPointers = SqlSchema.findAll({
        Request: Schema.Void,
        Result: PendingPointers,
        execute: () => sql`
          SELECT p.session_id AS "sessionId", p.turn,
                 p.workstream_id AS "workstreamId", p.actions, p.next
          FROM pointer_pending p
          WHERE p.turn = (
            SELECT MIN(turn) FROM pointer_pending WHERE session_id = p.session_id
          )
          ORDER BY p.sequence
        `
      })
      const bindPointers = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) => sql`
          UPDATE pointer_pending SET workstream_id = ${workstreamId}
          WHERE session_id = ${sessionId} AND turn = ${turn}
        `
      })
      const advancePointers = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) => sql`
          UPDATE pointer_pending SET next = next + 1
          WHERE session_id = ${sessionId} AND turn = ${turn}
        `
      })
      const deletePointers = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) => sql`
          DELETE FROM pointer_pending WHERE session_id = ${sessionId} AND turn = ${turn}
        `
      })

      const findEvidence = SqlSchema.findAll({
        Request: Schema.Void,
        Result: PendingEvidence,
        execute: () => sql`
          SELECT e.session_id AS "sessionId", e.turn, e.workstream_id AS "workstreamId",
                 e.late, e.rebuilt, e.payload
          FROM evidence_pending e JOIN checker_snapshots s
            ON s.session_id = e.session_id AND s.point = 'turn:' || e.turn
          ORDER BY e.turn, e.session_id, e.workstream_id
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
            INSERT INTO decision_turns (session_id, turn, workstream_id, pending, own)
            SELECT DISTINCT session_id, ${turn}, workstream_id, 1, 1 FROM decision_turns
            WHERE session_id = ${sessionId} AND turn <= ${turn} AND pending = 0
            ON CONFLICT (session_id, turn, workstream_id) DO UPDATE SET pending = 1, own = 1
          `
      })

      const sourcePending = sql`EXISTS (
        SELECT 1 FROM evidence_pending e
        WHERE e.session_id = t.source_session_id AND e.turn = t.source_turn
          AND e.workstream_id = t.workstream_id
      )`

      const findPending = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ ...CheckedInterval.fields, own: Schema.Literals([0, 1]) }),
        execute: () =>
          // A check of its own decisions never waits for a touch. One of
          // touches alone waits while all of them wait for the evidence they
          // touched: until then, which decisions they touched is not known.
          // Each is judged by a later check once it is written (0010).
          sql`
            SELECT d.session_id AS "sessionId", d.turn, d.workstream_id AS "workstreamId", d.own
            FROM decision_turns d
            WHERE d.pending = 1 AND NOT EXISTS (
              SELECT 1 FROM checker_runs c JOIN sessions s ON s.id = c.session_id
              WHERE c.reporting_session_id = d.session_id AND c.workstream_id = d.workstream_id
                AND c.checked_turn < d.turn AND s.closed_at IS NULL
            ) AND (d.own = 1 OR NOT EXISTS (
              SELECT 1 FROM stale_touches t
              WHERE t.session_id = d.session_id AND t.workstream_id = d.workstream_id
                AND t.turn <= d.turn AND t.judged = 0 AND ${sourcePending}
            ) OR EXISTS (
              SELECT 1 FROM stale_touches t
              WHERE t.session_id = d.session_id AND t.workstream_id = d.workstream_id
                AND t.turn <= d.turn AND t.judged = 0 AND NOT ${sourcePending}
            ))
            ORDER BY d.turn, d.session_id, d.workstream_id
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

      const insertBoundaries = SqlSchema.findAll({
        Request: SessionTurn,
        Result: Schema.Struct({ workstreamId: WorkstreamId }),
        execute: ({ sessionId, turn }) => sql`
          INSERT INTO decision_boundaries (session_id, turn, workstream_id, project_id)
          SELECT e.session_id, e.turn, e.workstream_id, s.project_id
          FROM evidence_pending e JOIN sessions s ON s.id = e.session_id
          WHERE e.session_id = ${sessionId} AND e.turn = ${turn}
          ON CONFLICT DO NOTHING
          RETURNING workstream_id AS "workstreamId"
        `
      })

      const ChangedFiles = Schema.Struct({
        ...SessionTurn.fields,
        changed: Schema.fromJsonString(Schema.Array(Schema.String))
      })

      const insertBoundaryFiles = SqlSchema.void({
        Request: ChangedFiles,
        execute: ({ sessionId, turn, changed }) => sql`
          INSERT INTO decision_boundary_files (session_id, turn, path)
          SELECT ${sessionId}, ${turn}, value FROM json_each(${changed}) WHERE true
          ON CONFLICT DO NOTHING
        `
      })

      const insertTouches = SqlSchema.findAll({
        Request: Schema.Struct({ ...ChangedFiles.fields, checkDue: Schema.Literals([0, 1]) }),
        Result: Schema.Struct({ workstreamId: WorkstreamId }),
        execute: (request) => touchesStatement(sql, request)
      })

      const TouchRow = Schema.Struct({
        turn: Turn,
        workstreamId: WorkstreamId,
        sourceSessionId: SessionId,
        sourceTurn: Turn,
        files: Schema.fromJsonString(Schema.Array(Schema.String)),
        pending: Schema.Literals([0, 1])
      })
      const toTouch = ({ pending, files, ...rest }: typeof TouchRow.Type): StaleTouch => ({
        ...rest,
        files: files.toSorted(),
        pending: pending === 1
      })
      const touchColumns = sql`
        t.turn, t.workstream_id AS "workstreamId", t.source_session_id AS "sourceSessionId",
        t.source_turn AS "sourceTurn", t.files, ${sourcePending} AS pending
      `

      // Only touches made with the checker on at their boundary (0010): one
      // made with it off is told in the notice and never checked.
      const findTouches = SqlSchema.findAll({
        Request: CheckedInterval,
        Result: TouchRow,
        execute: ({ sessionId, turn, workstreamId }) => sql`
          SELECT ${touchColumns} FROM stale_touches t
          WHERE t.session_id = ${sessionId} AND t.workstream_id = ${workstreamId}
            AND t.turn <= ${turn} AND t.check_due = 1 AND t.judged = 0
          ORDER BY t.turn, t.source_session_id, t.source_turn
        `
      })

      const findNotices = SqlSchema.findAll({
        Request: SessionId,
        Result: TouchRow,
        execute: (sessionId) => sql`
          SELECT ${touchColumns} FROM stale_touches t
          WHERE t.session_id = ${sessionId} AND t.notice = 1
          ORDER BY t.turn, t.workstream_id, t.source_session_id, t.source_turn
        `
      })

      const updateNotice = SqlSchema.void({
        Request: Schema.Struct({
          sessionId: SessionId,
          turn: Turn,
          workstreamId: WorkstreamId,
          sourceSessionId: SessionId,
          sourceTurn: Turn
        }),
        execute: ({ sessionId, turn, workstreamId, sourceSessionId, sourceTurn }) => sql`
          UPDATE stale_touches SET notice = 0
          WHERE session_id = ${sessionId} AND turn = ${turn} AND workstream_id = ${workstreamId}
            AND source_session_id = ${sourceSessionId} AND source_turn = ${sourceTurn}
        `
      })

      // Once a boundary's evidence is written, its touches with the checker
      // on at their boundary that no written check judged are due for a
      // check of touches alone at the touching session's latest boundary,
      // unless a due check will cover them. When that boundary has a check
      // already, the session's next boundary with the checker on makes them
      // due (`insertDueOfJudging`).
      const insertDueOfSource = SqlSchema.void({
        Request: CheckedInterval,
        execute: (interval) => dueOfSourceStatement(sql, interval)
      })

      // At a boundary with the checker on, the session's touches that no
      // written check judged and whose evidence is written are due as well.
      const insertDueOfJudging = SqlSchema.void({
        Request: SessionTurn,
        execute: ({ sessionId, turn }) => sql`
          INSERT INTO decision_turns (session_id, turn, workstream_id, pending, own)
          SELECT DISTINCT ${sessionId}, ${turn}, t.workstream_id, 1, 0 FROM stale_touches t
          WHERE t.session_id = ${sessionId} AND t.turn < ${turn} AND t.check_due = 1
            AND t.judged = 0 AND NOT ${sourcePending}
          ON CONFLICT (session_id, turn, workstream_id) DO UPDATE SET pending = 1
        `
      })

      const updateJudged = SqlSchema.void({
        Request: Schema.Struct({ sessionId: SessionId, ...TouchKey.fields }),
        execute: ({ sessionId, turn, workstreamId, sourceSessionId, sourceTurn }) => sql`
          UPDATE stale_touches SET judged = 1
          WHERE session_id = ${sessionId} AND turn = ${turn} AND workstream_id = ${workstreamId}
            AND source_session_id = ${sourceSessionId} AND source_turn = ${sourceTurn}
        `
      })

      const markJudged = SqlSchema.void({
        Request: SessionId,
        execute: (checkerId) => sql`
          UPDATE stale_touches SET judged = 1
          WHERE EXISTS (
            SELECT 1 FROM checker_runs c, json_each(c.touches) k
            WHERE c.session_id = ${checkerId}
              AND stale_touches.session_id = c.reporting_session_id
              AND stale_touches.turn = json_extract(k.value, '$.turn')
              AND stale_touches.workstream_id = json_extract(k.value, '$.workstreamId')
              AND stale_touches.source_session_id = json_extract(k.value, '$.sourceSessionId')
              AND stale_touches.source_turn = json_extract(k.value, '$.sourceTurn')
          )
        `
      })

      const insertDue = SqlSchema.void({
        Request: CheckedInterval,
        execute: ({ sessionId, turn, workstreamId }) => sql`
          INSERT INTO decision_turns (session_id, turn, workstream_id, pending, own)
          VALUES (${sessionId}, ${turn}, ${workstreamId}, 1, 0)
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
          // What it was given of touches is judged: no later check repeats it.
          yield* markJudged(sessionId)
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.markChecked"))
      )

      const recordWorkflowDecision = SqlSchema.void({
        Request: Schema.Struct({ ...CheckedInterval.fields, decisionId: EntryId }),
        execute: ({ sessionId, turn, workstreamId, decisionId }) => sql`
          INSERT INTO workflow_decisions (session_id, turn, workstream_id, decision_id)
          VALUES (${sessionId}, ${turn}, ${workstreamId}, ${decisionId}) ON CONFLICT DO NOTHING
        `
      })

      const recordDecisionWrite = Effect.fn("CheckerStore.recordDecisionWrite")(
        function* (interval: CheckedInterval) {
          yield* insertDecisionWrite(interval)
          yield* insertEvidenceAttempt(interval)
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.recordDecisionWrite"))
      )

      const recordTurn = Effect.fn("CheckerStore.recordTurn")(
        function* (
          sessionId: SessionId,
          turn: number,
          atEnd: Snapshot,
          check = true,
          changed: ReadonlySet<string> = new Set(),
          pointers: readonly PointerAction[] = []
        ) {
          if (!(yield* recordSnapshot(sessionId, turnPoint(turn), atEnd))) return
          yield* deletePushBaseline({ sessionId, turn })
          const [first, ...remaining] = pointers
          if (first !== undefined)
            yield* insertPointers({
              sessionId,
              turn,
              actions: [first, ...remaining]
            })
          const comments = pointers.filter(({ action }) => action === "commented")
          if (comments.length > 0) {
            const at = yield* Clock.currentTimeMillis
            for (const [pointerNo, { link }] of comments.entries()) {
              const item = forgeItemRefOf(link.target, anyJiraSite)
              if (item !== undefined)
                yield* recordWorkflowComment({
                  sessionId,
                  turn,
                  itemUrl: canonicalItemUrl(item.url),
                  pointerNo,
                  at
                })
            }
          }
          if (check) yield* markPending({ sessionId, turn })
          yield* deleteTurn({ sessionId, turn })
          if (check) yield* insertDueOfJudging({ sessionId, turn })
          const files = { sessionId, turn, changed: [...changed] }
          const evidenced = yield* insertBoundaries({ sessionId, turn })
          if (evidenced.length > 0 && changed.size > 0) yield* insertBoundaryFiles(files)
          if (changed.size === 0) return
          const touched = yield* insertTouches({ ...files, checkDue: check ? 1 : 0 })
          if (!check) return
          for (const workstreamId of new Set(touched.map((row) => row.workstreamId)))
            yield* insertDue({ sessionId, turn, workstreamId })
        },
        committed,
        Effect.andThen(pendingChanged.open),
        Effect.andThen(evidenceChanged.open),
        Effect.andThen(Effect.asVoid(pointersChanged.open)),
        Effect.catchTags(storeFailures("CheckerStore.recordTurn"))
      )

      const touches = Effect.fn("CheckerStore.touches")(
        function* (interval: CheckedInterval) {
          return (yield* findTouches(interval)).map(toTouch)
        },
        Effect.catchTags(storeFailures("CheckerStore.touches"))
      )

      const notices = Effect.fn("CheckerStore.notices")(
        function* (sessionId: SessionId) {
          return (yield* findNotices(sessionId)).map(toTouch)
        },
        Effect.catchTags(storeFailures("CheckerStore.notices"))
      )

      const markTouchesJudged = Effect.fn("CheckerStore.markJudged")(
        function* (sessionId: SessionId, judged: ReadonlyArray<TouchKey>) {
          for (const key of judged) yield* updateJudged({ sessionId, ...key })
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.markJudged"))
      )

      const clearNotices = Effect.fn("CheckerStore.clearNotices")(
        function* (sessionId: SessionId, told: ReadonlyArray<NoticeKey>) {
          for (const { turn, workstreamId, sourceSessionId, sourceTurn } of told)
            yield* updateNotice({ sessionId, turn, workstreamId, sourceSessionId, sourceTurn })
        },
        committed,
        Effect.catchTags(storeFailures("CheckerStore.clearNotices"))
      )

      // The evidence is written, or will never be: wake the checks of its
      // touches, and make them due when nothing else covers them.
      const clearEvidence = Effect.fn("CheckerStore.clearEvidence")(
        function* (interval: CheckedInterval) {
          yield* deleteEvidence(interval)
          yield* insertDueOfSource(interval)
        },
        committed,
        Effect.andThen(pendingChanged.open),
        Effect.catchTags(storeFailures("CheckerStore.clearEvidence"))
      )

      const duePending = findPending(undefined).pipe(
        Effect.map((rows) =>
          firstOfEach(rows).map(({ own, ...interval }): DueCheck => ({
            ...interval,
            own: own === 1
          }))
        ),
        Effect.catchTags(storeFailures("CheckerStore.duePending"))
      )
      const dueEvidence = findEvidence(undefined).pipe(
        Effect.map(firstOfEach),
        Effect.catchTags(storeFailures("CheckerStore.dueEvidence"))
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
        savePushBaseline: (turn, refs) =>
          upsertPushBaseline({ ...turn, refs }).pipe(
            Effect.catchTags(storeFailures("CheckerStore.savePushBaseline"))
          ),
        pushBaseline: (turn) =>
          findPushBaseline(turn).pipe(
            Effect.map((row) => Option.getOrUndefined(row)?.refs ?? null),
            Effect.catchTags(storeFailures("CheckerStore.pushBaseline"))
          ),
        withDecisionWrites,
        recordDecisionWrite,
        recordWorkflowDecision: (interval, decisionId) =>
          recordWorkflowDecision({ ...interval, decisionId }).pipe(
            Effect.catchTags(storeFailures("CheckerStore.recordWorkflowDecision"))
          ),
        recordTurn,
        duePending,
        nextPending: duePending.pipe(
          Effect.map((due) =>
            Option.map(Option.fromNullishOr(due[0]), ({ sessionId, turn, workstreamId }) => ({
              sessionId,
              turn,
              workstreamId
            }))
          )
        ),
        pendingChanged,
        touches,
        notices,
        markJudged: markTouchesJudged,
        clearNotices,
        dueEvidence,
        nextEvidence: dueEvidence.pipe(Effect.map((due) => Option.fromNullishOr(due[0]))),
        evidenceChanged,
        duePointers: findPointers(undefined).pipe(
          Effect.catchTags(storeFailures("CheckerStore.duePointers"))
        ),
        pointersChanged,
        bindPointers: (turn, workstreamId) =>
          bindPointers({ ...turn, workstreamId }).pipe(
            Effect.catchTags(storeFailures("CheckerStore.bindPointers"))
          ),
        advancePointers: (turn) =>
          advancePointers(turn).pipe(
            Effect.catchTags(storeFailures("CheckerStore.advancePointers"))
          ),
        clearPointers: (turn) =>
          deletePointers(turn).pipe(Effect.catchTags(storeFailures("CheckerStore.clearPointers"))),
        saveEvidence: (interval, payload) =>
          updateEvidence({ ...interval, payload }).pipe(
            Effect.catchTags(storeFailures("CheckerStore.saveEvidence"))
          ),
        // A check of a touch waits for the evidence it touched: wake it.
        clearEvidence,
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

/**
 * The touches of a boundary (0010): the boundaries of the project that
 * evidenced decisions, but the session's own of this turn, whose turns
 * changed a file this one did. `CROSS JOIN` fixes the plan: each changed
 * path, its boundary files through the path index, then their boundaries by
 * key, so its cost follows the turn's changes and not the project's history.
 * Exported for the test of that plan.
 */
export const touchesStatement = (
  sql: SqlClient.SqlClient,
  {
    sessionId,
    turn,
    changed,
    checkDue
  }: { sessionId: string; turn: number; changed: string; checkDue: 0 | 1 }
) => sql`
  INSERT INTO stale_touches
    (session_id, turn, workstream_id, source_session_id, source_turn, files, notice, check_due)
  SELECT ${sessionId}, ${turn}, b.workstream_id, b.session_id, b.turn,
         json_group_array(f.path), 1, ${checkDue}
  FROM json_each(${changed}) c
  CROSS JOIN decision_boundary_files f ON f.path = c.value
  CROSS JOIN decision_boundaries b ON b.session_id = f.session_id AND b.turn = f.turn
  WHERE b.project_id = (SELECT project_id FROM sessions WHERE id = ${sessionId})
    AND NOT (b.session_id = ${sessionId} AND b.turn >= ${turn})
  GROUP BY b.session_id, b.turn, b.workstream_id
  ON CONFLICT DO NOTHING
  RETURNING workstream_id AS "workstreamId"
`

/**
 * Makes the checks of a boundary's touches due once its evidence is written
 * (`insertDueOfSource`). It finds the touches by their source, through the
 * `stale_touches_source` index. Exported for the test of that plan.
 */
export const dueOfSourceStatement = (
  sql: SqlClient.SqlClient,
  { sessionId, turn, workstreamId }: { sessionId: string; turn: number; workstreamId: string }
) => sql`
  INSERT INTO decision_turns (session_id, turn, workstream_id, pending, own)
  SELECT DISTINCT x.session_id, x.latest, x.workstream_id, 1, 0 FROM (
    SELECT t.session_id, t.workstream_id, (
      SELECT MAX(CAST(substr(s.point, 6) AS INTEGER)) FROM checker_snapshots s
      WHERE s.session_id = t.session_id AND s.point LIKE 'turn:%'
    ) AS latest
    FROM stale_touches t
    WHERE t.source_session_id = ${sessionId} AND t.source_turn = ${turn}
      AND t.workstream_id = ${workstreamId} AND t.check_due = 1 AND t.judged = 0
      AND NOT EXISTS (
        SELECT 1 FROM decision_turns d
        WHERE d.session_id = t.session_id AND d.workstream_id = t.workstream_id
          AND d.turn >= t.turn AND d.pending = 1
      )
  ) x
  WHERE x.latest IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM checker_runs c
    WHERE c.reporting_session_id = x.session_id AND c.workstream_id = x.workstream_id
      AND c.checked_turn = x.latest
  )
  ON CONFLICT (session_id, turn, workstream_id) DO UPDATE SET pending = 1
`
