// What the stores share to write to a session's update log. Only the stores
// use this: everything else goes through their services.
import {
  droppedPromptsNotice,
  IdempotencyKey,
  PermissionOutcome,
  PermissionRequestId,
  type QuestionOutcome,
  QuestionRequestId,
  Prompt,
  type PromptOrigin,
  SessionId,
  SessionNotFound,
  SessionState,
  SessionUpdate,
  SessionUpdateEnvelope,
  Timestamp,
  UserMessageId
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"

/** The `update_json` column: an update in its encoded form. */
export const StoredUpdate = Schema.fromJsonString(SessionUpdate)

/** The code of a turn's error that has none of its own: JSON-RPC's, as in ACP. */
export const internalError = -32603

/**
 * Runs a store write in a transaction of its own, and dies inside another.
 *
 * Subscribers are woken, and a prompt is handed to a driver, as soon as a write
 * returns, so it must be committed by then. Inside a caller's transaction it
 * would only be a savepoint, which the caller could still roll back.
 *
 * A fiber forked inside a transaction keeps that context after the commit, so
 * its writes die too. Fork such a worker outside the transaction.
 */
/**
 * Where a prompt's key counts: the engineer's prompts, or events. The same key
 * in both is two prompts (decision-review 0014).
 */
export const KeyScope = Schema.Literals(["prompt", "event"])
export type KeyScope = typeof KeyScope.Type
export const keyScopeOf = (origin: PromptOrigin | undefined): KeyScope =>
  origin === undefined ? "prompt" : "event"

export const ownTransaction =
  (sql: SqlClient.SqlClient) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(sql.transactionService).pipe(
      Effect.flatMap((enclosing) =>
        Option.isSome(enclosing)
          ? Effect.die(new Error("A store write was called inside a transaction"))
          : sql.withTransaction(self)
      )
    )

// The caller's value as it is now, checked and copied without yielding, so
// that a later change to the object cannot reach the row, split a request's
// ids, or swap an answer after it was checked.
export const snapshot = <S extends Schema.Codec<unknown, string>>(json: S, value: S["Type"]) =>
  Effect.fromResult(Schema.encodeResult(json)(value)).pipe(
    Effect.flatMap(Schema.decodeEffect(json))
  )

/** The prompts a cancel or a close dropped, and the notice that says so. */
export interface DroppedPrompts {
  /** Oldest first. Their content is in the transcript. */
  readonly droppedPrompts: ReadonlyArray<UserMessageId>
  /** Empty when nothing was dropped. */
  readonly envelopes: ReadonlyArray<SessionUpdateEnvelope>
}

/** A cancelled request, and the `permission_resolved` that was logged for it. */
export interface CancelledPermission {
  readonly requestId: PermissionRequestId
  readonly envelope: SessionUpdateEnvelope
}

const cancelled: PermissionOutcome = { outcome: "cancelled" }

/**
 * The updates that announce a change to a session's summary (`SessionSummary`):
 * its state, its pending requests, its config, title, checkout and
 * closing. Everything else in a transcript, streamed output above all, leaves
 * the list of sessions as it is.
 */
const listed = new Set<SessionUpdate["sessionUpdate"]>([
  "state_update",
  "permission_request",
  "permission_resolved",
  "question_request",
  "question_resolved",
  "config_option_update",
  "session_info_update"
])

/**
 * The next revision in the list of sessions: one more than the highest so far.
 * Writes run one at a time, so no two sessions get the same, and a reader that
 * has seen a revision has seen every change before it.
 */
export const nextRevision = (sql: SqlClient.SqlClient) =>
  sql`(SELECT COALESCE(MAX(revision), 0) + 1 FROM sessions)`

/**
 * Of the prompt `p`: that it waits to be sent. One of a workflow's run whose
 * cancellation is recorded does not, whatever becomes of the Agent Manager
 * before the prompt is dropped (workflows 0011).
 */
export const promptWaits = (sql: SqlClient.SqlClient) => sql`
  p.dispatched_at IS NULL AND p.dropped_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM session_updates asked JOIN workflow_runs run
      ON run.id = CASE WHEN json_valid(asked.update_json)
        THEN json_extract(asked.update_json, '$.origin.step.runId') END
    WHERE asked.session_id = p.session_id AND asked.cursor = p.cursor AND run.cancelling = 1
  )
`

/** Statements on the update log. Each runs in the calling store's transaction. */
export const makeSessionLog = (
  sql: SqlClient.SqlClient,
  transcriptAppended: (sessionId: SessionId) => Effect.Effect<void>,
  coordinatorScope: string,
  workflowChanged = Effect.void
) => {
  // One statement reads the last cursor and inserts the next, and it
  // inserts nothing when the session does not exist.
  const insertNext = SqlSchema.findOneOption({
    Request: Schema.Struct({ sessionId: SessionId, timestamp: Timestamp, update: StoredUpdate }),
    Result: Schema.Struct({ ...SessionUpdateEnvelope.fields, update: StoredUpdate }),
    execute: ({ sessionId, timestamp, update }) =>
      sql`
        INSERT INTO session_updates (session_id, cursor, timestamp, update_json)
        SELECT s.id,
               COALESCE((SELECT MAX(u.cursor) FROM session_updates u WHERE u.session_id = s.id), 0) + 1,
               ${timestamp}, ${update}
        FROM sessions s
        WHERE s.id = ${sessionId}
        RETURNING cursor, timestamp, update_json AS "update"
      `
  })

  const setSessionState = SqlSchema.void({
    Request: Schema.Struct({ sessionId: SessionId, state: SessionState, at: Timestamp }),
    execute: ({ sessionId, state, at }) =>
      sql`UPDATE sessions SET state = ${state}, updated_at = ${at} WHERE id = ${sessionId}`
  })

  // Reads no content, so a prompt whose transcript entry is corrupt can
  // still be dropped.
  const dropWaiting = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: SessionId, at: Timestamp, includeEvents: Schema.Boolean }),
    Result: Schema.Struct({ cursor: Schema.Natural, messageId: UserMessageId }),
    execute: ({ sessionId, at, includeEvents }) =>
      sql`
        UPDATE prompts SET dropped_at = ${at}
        WHERE session_id = ${sessionId} AND dispatched_at IS NULL AND dropped_at IS NULL
        AND (${includeEvents ? 1 : 0} = 1 OR key_scope = 'prompt')
        RETURNING cursor, message_id AS "messageId"
      `
  })

  const setRevision = SqlSchema.void({
    Request: SessionId,
    execute: (sessionId) =>
      sql`UPDATE sessions SET revision = ${nextRevision(sql)} WHERE id = ${sessionId}`
  })

  // Pin the enabled definition in the same commit as the turn's end. A
  // restart between this commit and the engine submission leaves a pending run.
  const startsFromDecisions = SqlSchema.findAll({
    Request: Schema.Struct({ sessionId: SessionId, at: Timestamp }),
    Result: Schema.Struct({ value: Schema.String }),
    execute: ({ sessionId, at }) => sql`
      WITH current_turn(turn) AS (
        SELECT COUNT(*) FROM prompts WHERE session_id = ${sessionId} AND dispatched_at IS NOT NULL
      ),
      matching AS (
        SELECT 'turn:' || e.id || ':' || ${sessionId} || ':' || t.turn AS id,
               e.id AS enablement, e.value, e.definition, t.turn
        FROM workflow_enablements e, current_turn t
        WHERE e.coordinator_scope = ${coordinatorScope}
          AND json_extract(e.value, '$.enabled') = 1 AND t.turn > 0
          AND json_extract(e.definition, '$.trigger.type') = 'decisions_written'
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = ${sessionId} AND s.workflow_origin IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM checker_runs c WHERE c.session_id = ${sessionId})
          AND EXISTS (
            SELECT 1 FROM workflow_decisions d WHERE d.session_id = ${sessionId}
              AND d.turn = t.turn AND d.workstream_id = json_extract(e.value, '$.workstreamId')
          )
      )
      INSERT INTO workflow_runs (id, value, definition, coordinator_scope)
      SELECT m.id, json_object(
        'runId', m.id, 'enablementId', m.enablement, 'workflowId', json_extract(m.value, '$.workflowId'),
        'workflowName', json_extract(m.value, '$.workflowName'), 'version', json_extract(m.value, '$.version'),
        'projectId', json_extract(m.value, '$.projectId'), 'workstreamId', json_extract(m.value, '$.workstreamId'),
        'trigger', json_object(
          'type', 'decisions_written', 'sessionId', ${sessionId}, 'turn', m.turn,
          'decisions', json((SELECT json_group_array(decision_id) FROM (
            SELECT decision_id FROM workflow_decisions d WHERE d.session_id = ${sessionId}
              AND d.turn = m.turn AND d.workstream_id = json_extract(m.value, '$.workstreamId')
            ORDER BY decision_id LIMIT 100
          )))
        ),
        'state', 'starting', 'currentStep', NULL, 'createdAt', ${at}, 'endedAt', NULL, 'reason', NULL
      ), m.definition, ${coordinatorScope} FROM matching m WHERE true
      ON CONFLICT DO NOTHING RETURNING value
    `
  })
  const logDecisionRun = SqlSchema.void({
    Request: Schema.String,
    execute: (run) => sql`
      INSERT INTO workflow_run_updates (change, coordinator_scope)
      VALUES (json_object('type', 'run', 'run', json(${run})), ${coordinatorScope})
    `
  })

  /**
   * Gives the update the session's next cursor. A `state_update` also sets the
   * session's state, from the row as stored: the caller's object may have
   * changed since it was encoded. An update that changes what a list of
   * sessions shows gives the session its next revision.
   */
  const append = Effect.fnUntraced(function* (
    sessionId: SessionId,
    update: SessionUpdate,
    timestamp: number
  ) {
    const row = yield* insertNext({ sessionId, timestamp, update })
    if (Option.isNone(row)) return yield* new SessionNotFound({ sessionId })
    const stored = row.value.update
    if (stored.sessionUpdate === "state_update") {
      yield* setSessionState({ sessionId, state: stored.state, at: timestamp })
      if (stored.state === "idle" && stored.stopReason !== undefined) {
        const runs = yield* startsFromDecisions({ sessionId, at: timestamp })
        for (const { value } of runs) yield* logDecisionRun(value)
        // The worker's connection cannot read until this transaction releases it.
        if (runs.length > 0) yield* workflowChanged
      }
    }
    if (listed.has(stored.sessionUpdate)) yield* setRevision(sessionId)
    yield* sql.afterCommit(transcriptAppended(sessionId))
    return row.value
  })

  /** `append` where a row the transaction has read already names the session. */
  const appendExisting = (sessionId: SessionId, update: SessionUpdate, timestamp: number) =>
    append(sessionId, update, timestamp).pipe(Effect.catchTag("SessionNotFound", Effect.die))

  const insertPrompt = SqlSchema.void({
    Request: Schema.Struct({
      sessionId: SessionId,
      cursor: SessionUpdateEnvelope.fields.cursor,
      messageId: UserMessageId,
      key: Schema.NullOr(IdempotencyKey),
      scope: KeyScope
    }),
    execute: ({ sessionId, cursor, messageId, key, scope }) =>
      sql`
        INSERT INTO prompts (session_id, cursor, message_id, idempotency_key, key_scope)
        VALUES (${sessionId}, ${cursor}, ${messageId}, ${key}, ${scope})
      `
  })

  /** Adds both parts of an accepted prompt inside the caller's transaction. */
  const enqueuePrompt = Effect.fnUntraced(function* (
    sessionId: SessionId,
    messageId: UserMessageId,
    prompt: Prompt,
    key: IdempotencyKey | undefined,
    now: number,
    origin?: PromptOrigin
  ) {
    // A user_message update may have no content, but a prompt may not.
    const content = yield* Schema.encodeEffect(Prompt)(prompt).pipe(
      Effect.flatMap(Schema.decodeEffect(Prompt))
    )
    const envelope = yield* append(
      sessionId,
      {
        sessionUpdate: "user_message",
        messageId,
        content,
        ...(origin === undefined ? {} : { origin })
      },
      now
    )
    yield* insertPrompt({
      sessionId,
      cursor: envelope.cursor,
      messageId,
      key: key ?? null,
      scope: keyScopeOf(origin)
    })
    return envelope
  })

  /** Drops matching undispatched prompts, and logs a notice naming them. */
  const dropPrompts = Effect.fnUntraced(function* (
    sessionId: SessionId,
    at: number,
    includeEvents = true
  ) {
    const rows = yield* dropWaiting({ sessionId, at, includeEvents })
    // RETURNING promises no order.
    const droppedPrompts = rows.toSorted((a, b) => a.cursor - b.cursor).map((row) => row.messageId)
    const dropped: DroppedPrompts = {
      droppedPrompts,
      envelopes:
        rows.length === 0
          ? []
          : [yield* appendExisting(sessionId, droppedPromptsNotice(droppedPrompts), at)]
    }
    return dropped
  })

  const findPendingIds = SqlSchema.findAll({
    Request: SessionId,
    Result: Schema.Struct({ id: PermissionRequestId }),
    execute: (sessionId) =>
      sql`
        SELECT id FROM permission_requests
        WHERE session_id = ${sessionId} AND outcome IS NULL
        ORDER BY created_at, id
      `
  })

  const updateOutcome = SqlSchema.void({
    Request: Schema.Struct({
      id: PermissionRequestId,
      outcome: Schema.fromJsonString(PermissionOutcome),
      answeredAt: Timestamp
    }),
    execute: ({ id, outcome, answeredAt }) =>
      sql`
        UPDATE permission_requests SET outcome = ${outcome}, answered_at = ${answeredAt}
        WHERE id = ${id}
      `
  })

  /** Answers a request that the transaction has found pending. */
  const answerPermission = Effect.fnUntraced(function* (
    sessionId: SessionId,
    requestId: PermissionRequestId,
    outcome: PermissionOutcome,
    now: number
  ) {
    yield* updateOutcome({ id: requestId, outcome, answeredAt: now })
    return yield* appendExisting(
      sessionId,
      { sessionUpdate: "permission_resolved", requestId, outcome },
      now
    )
  })

  /**
   * Answers every pending request `cancelled`, oldest first. Works on ids
   * alone, so a corrupt request cannot keep a session from being settled.
   */
  const cancelPermissions = Effect.fnUntraced(function* (sessionId: SessionId, now: number) {
    return yield* Effect.forEach(yield* findPendingIds(sessionId), ({ id }) =>
      answerPermission(sessionId, id, cancelled, now).pipe(
        Effect.map((envelope): CancelledPermission => ({ requestId: id, envelope }))
      )
    )
  })

  const resolveQuestion = SqlSchema.void({
    Request: Schema.Struct({ id: QuestionRequestId, cursor: SessionUpdateEnvelope.fields.cursor }),
    execute: ({ id, cursor }) =>
      sql`UPDATE question_requests SET resolved = ${cursor} WHERE id = ${id}`
  })

  /** Only for a request this transaction found pending. */
  const answerQuestion = Effect.fnUntraced(function* (
    sessionId: SessionId,
    requestId: QuestionRequestId,
    outcome: QuestionOutcome,
    now: number
  ) {
    const envelope = yield* appendExisting(
      sessionId,
      { sessionUpdate: "question_resolved", requestId, outcome },
      now
    )
    yield* resolveQuestion({ id: requestId, cursor: envelope.cursor })
    return envelope
  })

  const pendingQuestions = SqlSchema.findAll({
    Request: SessionId,
    Result: Schema.Struct({ id: QuestionRequestId }),
    execute: (sessionId) => sql`
      SELECT id FROM question_requests WHERE session_id = ${sessionId} AND resolved IS NULL
      ORDER BY cursor
    `
  })

  // Even a request whose content is unreadable can be cancelled.
  const cancelQuestions = Effect.fnUntraced(function* (sessionId: SessionId, now: number) {
    return yield* Effect.forEach(yield* pendingQuestions(sessionId), ({ id }) =>
      answerQuestion(sessionId, id, { outcome: "cancelled" }, now)
    )
  })

  return {
    append,
    appendExisting,
    enqueuePrompt,
    dropPrompts,
    answerPermission,
    cancelPermissions,
    answerQuestion,
    cancelQuestions
  }
}
