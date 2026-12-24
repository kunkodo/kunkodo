import { TranscriptSignals } from "./TranscriptSignals.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"
import {
  droppedPromptsNotice,
  IdempotencyKey,
  Prompt,
  PromptOrigin,
  SessionClosed,
  SessionId,
  SessionNotFound,
  type SessionUpdate,
  SessionUpdateEnvelope,
  type SessionUpdatePage,
  SessionUpdateRange,
  type StoreError,
  Timestamp,
  unreadablePromptNotice,
  UserMessageId
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import {
  type DroppedPrompts,
  KeyScope,
  keyScopeOf,
  makeSessionLog,
  ownTransaction,
  promptWaits,
  StoredUpdate
} from "./SessionLog.ts"
import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

/**
 * What `append` takes. The other updates record a change to something a store
 * keeps, so the method that makes the change logs them with it: prompts here
 * with `appendUserMessage`, config, title, closing and checkout in
 * `SessionStore`, permissions in `PermissionStore` and questions in `QuestionStore`.
 */
export type LoggedUpdate = Exclude<
  SessionUpdate,
  {
    readonly sessionUpdate:
      | "user_message"
      | "config_option_update"
      | "session_info_update"
      | "permission_request"
      | "permission_resolved"
      | "question_request"
      | "question_resolved"
  }
>

/** What `appendUserMessage` takes. */
export const NewUserMessage = Schema.Struct({
  sessionId: SessionId,
  messageId: UserMessageId,
  content: Prompt,
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
  /** Where it came from, when it is not the engineer's own words. */
  origin: Schema.optionalKey(PromptOrigin)
})
export type NewUserMessage = typeof NewUserMessage.Type

/**
 * What `appendUserMessage` did. A repeated key appends nothing and returns
 * the message id the key first inserted.
 */
export type AppendedUserMessage = {
  readonly messageId: UserMessageId
  /** Of the message's `user_message`: for a repeated key, the first one's. */
  readonly cursor: number
} & (
  | { readonly duplicate: false; readonly envelope: SessionUpdateEnvelope }
  | { readonly duplicate: true }
)

/** An accepted prompt, as the driver's `startTurn` takes it. */
export interface AcceptedPrompt {
  readonly messageId: UserMessageId
  readonly prompt: Prompt
}

/** A prompt to hand to the driver now, and the `running` update that was logged. */
export interface DispatchedPrompt extends AcceptedPrompt {
  readonly origin?: PromptOrigin
  readonly envelope: SessionUpdateEnvelope
}

// The id is in the column and in the stored message. A row where they differ
// is corrupt.
const PromptRow = Schema.Struct({
  cursor: SessionUpdateEnvelope.fields.cursor,
  messageId: UserMessageId,
  message: Schema.fromJsonString(
    Schema.Struct({
      sessionUpdate: Schema.Literal("user_message"),
      messageId: UserMessageId,
      content: Prompt,
      origin: Schema.optionalKey(PromptOrigin)
    })
  )
}).check(
  Schema.makeFilter(
    (row) => row.messageId === row.message.messageId || "The message id must match its column"
  )
)

const RawPromptRow = Schema.Struct({
  cursor: SessionUpdateEnvelope.fields.cursor,
  messageId: Schema.Unknown,
  message: Schema.Unknown
})

const toPrompt = ({ message }: typeof PromptRow.Type): AcceptedPrompt => ({
  messageId: message.messageId,
  prompt: message.content
})

// An update is decoded on its own, so that one bad row cannot fail a page.
const RawRow = Schema.Struct({
  cursor: SessionUpdateEnvelope.fields.cursor,
  timestamp: Timestamp,
  update: Schema.String
})

/**
 * A page also ends before its updates pass this many characters, unless the
 * first alone does. One message holds a whole page, and too large a message
 * fails every call on the connection. The reader asks again from its cursor.
 */
export const maxPageLength = 8 * 1024 * 1024

const unreadable: SessionUpdate = {
  sessionUpdate: "notice",
  severity: "error",
  title: "This entry could not be read",
  description: "The Agent Manager's record of it is damaged. The rest of the transcript is intact."
}

const decodeRow = Effect.fnUntraced(function* (sessionId: SessionId, row: typeof RawRow.Type) {
  const update = yield* Schema.decodeEffect(StoredUpdate)(row.update).pipe(
    Effect.catchTag("SchemaError", () =>
      // Only where it is. What is in the row is the engineer's transcript.
      Effect.logError(
        `UpdateLog: the update at cursor ${row.cursor} of session ${sessionId} could not be read`
      ).pipe(Effect.as(unreadable))
    )
  )
  const envelope: SessionUpdateEnvelope = { cursor: row.cursor, timestamp: row.timestamp, update }
  return envelope
})

/**
 * The per-session update log, which is the session's transcript, and the
 * prompts in it that are still to be handed to the agent.
 *
 * Each update gets the session's next cursor: 1, 2, 3 and so on, with no gaps,
 * however many appends run at once. Rows are never changed or deleted.
 *
 * A write returns once it is committed, so that a subscriber woken then finds
 * it. To keep that true, no write here may be called inside a transaction: it
 * dies if it is. The caller wakes the subscribers (`UpdateFeed`), and makes the
 * whole of it uninterruptible: the call, waking them, and handing over what it
 * returned. An interruption can arrive after the commit
 * and before the call returns, so `restore(call)` inside a mask still loses
 * the result: a dispatched prompt that nobody holds leaves its session
 * `running` until the next start. The session manager makes every write to a
 * session under that session's lock, which is uninterruptible.
 *
 * Updates are stored in their encoded form, so a variant this build does not
 * know is kept, and returned, exactly as it arrived.
 */
export class UpdateLog extends Context.Service<
  UpdateLog,
  {
    /**
     * Appends an update and returns it with its cursor and timestamp, decoded
     * from the stored row: exactly what `read` will return for it.
     *
     * A `state_update` also sets the session's `state`, in the same
     * transaction.
     */
    append(
      sessionId: SessionId,
      update: LoggedUpdate
    ): Effect.Effect<SessionUpdateEnvelope, SessionNotFound | StoreError>
    /**
     * Accepts a prompt: appends it as a `user_message` and records it as
     * undispatched, with its idempotency key if it has one, in one
     * transaction. A retry with the same key in the same session appends
     * nothing and returns the first message id, whatever content it carries.
     *
     * With `closing`, the session is treated as closed already: a new prompt
     * fails with `SessionClosed`, and a retry still gets its message id.
     */
    appendUserMessage(
      message: NewUserMessage,
      options?: { readonly closing?: boolean }
    ): Effect.Effect<AppendedUserMessage, SessionNotFound | SessionClosed | StoreError>
    /**
     * The session's accepted prompts that have not been handed to the driver,
     * in the order they were accepted. They survive a restart. One that cannot
     * be read is left out: `dispatchNext` drops it when its turn comes.
     */
    listUndispatched(sessionId: SessionId): Effect.Effect<ReadonlyArray<AcceptedPrompt>, StoreError>
    /** Whether any prompt waits, including one that cannot be read. */
    hasUndispatched(sessionId: SessionId): Effect.Effect<boolean, StoreError>
    /**
     * Takes the session's oldest undispatched prompt to start a turn with:
     * marks it dispatched and sets the session `running`, in one transaction.
     * Returns none when no prompt waits or the session is not idle, so it is
     * safe to call after every accepted prompt, every turn's end and every
     * restart.
     *
     * Call it BEFORE handing the prompt to the driver. Delivery is then at
     * most once: a crash in between loses the turn, where marking it
     * afterwards could run the same prompt twice. So open the agent first: a
     * prompt taken for an agent that then fails to start is not given back.
     *
     * The lost turn is not silent. The session is left `running`, so
     * `SessionStore.listUnfinished` finds it on the next start, and
     * `SessionStore.recover` tells the user and then the agent.
     *
     * A prompt that cannot be read does not block the ones behind it: it is
     * dropped, with an error notice in the log, and the next one is taken.
     * Those notices precede `envelope`, and are all there is when this returns
     * none, so wake the subscribers then too.
     *
     * It hands out whatever waits, also right after a cancelled turn. So a
     * cancel or a close first stops calling it, then calls
     * `dropUndispatched`, and only then interrupts the turn. See
     * `SessionStore.close`.
     */
    dispatchNext(sessionId: SessionId): Effect.Effect<Option.Option<DispatchedPrompt>, StoreError>
    failWorkflowPrompts(sessionId: SessionId): Effect.Effect<void, StoreError>
    dropPrompt(sessionId: SessionId, messageId: UserMessageId): Effect.Effect<void, StoreError>
    /** The running update that started this turn, when recorded at dispatch. */
    turnStart(sessionId: SessionId, turn: number): Effect.Effect<Option.Option<number>, StoreError>
    /**
     * Drops undispatched prompts of the session and logs a notice saying
     * how many. A cancel or a close calls it before it interrupts the turn,
     * or the turn's end would start the next prompt. `SessionStore.close` does
     * the same itself, but by then that is too late.
     */
    dropUndispatched(
      sessionId: SessionId,
      includeEvents?: boolean
    ): Effect.Effect<DroppedPrompts, StoreError>
    /**
     * Up to `limit` updates with a cursor greater than `afterCursor` (default 0),
     * in cursor order. A session with no updates, or no such session, gives
     * an empty array.
     *
     * An update that cannot be decoded is returned as an error `notice` at its
     * cursor, so that one damaged row does not block the rest. The row itself
     * is left as it is.
     */
    read(
      sessionId: SessionId,
      options: SessionUpdateRange
    ): Effect.Effect<ReadonlyArray<SessionUpdateEnvelope>, StoreError>
    /** The tool updates in a turn, paged without decoding the rest of the log. */
    readToolUpdates(
      sessionId: SessionId,
      afterCursor: number,
      throughCursor: number
    ): Effect.Effect<ReadonlyArray<SessionUpdateEnvelope>, StoreError>
    /**
     * Catch-up for ReadSessionUpdates: `read`, and the log's head, from one
     * snapshot.
     */
    readPage(
      sessionId: SessionId,
      options: SessionUpdateRange
    ): Effect.Effect<SessionUpdatePage, SessionNotFound | StoreError>
    /** The cursor of the session's last update, or 0 if it has none. */
    latestCursor(sessionId: SessionId): Effect.Effect<number, StoreError>
  }
>()("kunkodo/agent-manager/UpdateLog") {
  static readonly layer = Layer.effect(
    UpdateLog,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const log = makeSessionLog(
        sql,
        (yield* TranscriptSignals).appended,
        yield* workflowCoordinatorScope,
        (yield* WorkflowSignals).changed.open
      )
      const committed = ownTransaction(sql)

      const findRange = SqlSchema.findAll({
        Request: Schema.Struct({
          sessionId: SessionId,
          ...SessionUpdateRange.fields,
          throughCursor: Schema.optionalKey(Schema.Natural)
        }),
        Result: RawRow,
        execute: ({ sessionId, afterCursor, limit, throughCursor }) =>
          sql`
            SELECT cursor, timestamp, "update" FROM (
              SELECT *, SUM(LENGTH("update")) OVER before AS size, ROW_NUMBER() OVER before AS position
              FROM (
                SELECT cursor, timestamp, update_json AS "update"
                FROM session_updates
                WHERE session_id = ${sessionId} AND cursor > ${afterCursor ?? 0}
                ${
                  throughCursor === undefined
                    ? sql``
                    : sql`
                  AND cursor <= ${throughCursor}
                  AND CASE WHEN json_valid(update_json) THEN
                    json_extract(update_json, '$.sessionUpdate') IN (
                      'tool_call_update', 'tool_call_content_chunk'
                    )
                  END
                `
                }
                ORDER BY cursor
                LIMIT ${limit}
              )
              WINDOW before AS (ORDER BY cursor ROWS UNBOUNDED PRECEDING)
            )
            WHERE size <= ${maxPageLength} OR position = 1
            ORDER BY cursor
          `
      })

      const findLatestCursor = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ cursor: Schema.Natural }),
        execute: (sessionId) =>
          sql`
            SELECT COALESCE((SELECT MAX(u.cursor) FROM session_updates u WHERE u.session_id = s.id), 0) AS cursor
            FROM sessions s WHERE s.id = ${sessionId}
          `
      })

      const findClosed = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ closedAt: Timestamp }),
        execute: (id) =>
          sql`SELECT closed_at AS "closedAt" FROM sessions WHERE id = ${id} AND closed_at IS NOT NULL`
      })

      const findByKey = SqlSchema.findOneOption({
        Request: Schema.Struct({ sessionId: SessionId, key: IdempotencyKey, scope: KeyScope }),
        Result: Schema.Struct({
          messageId: UserMessageId,
          cursor: SessionUpdateEnvelope.fields.cursor
        }),
        execute: ({ sessionId, key, scope }) =>
          sql`
            SELECT message_id AS "messageId", cursor FROM prompts
            WHERE session_id = ${sessionId} AND key_scope = ${scope} AND idempotency_key = ${key}
          `
      })

      const findUndispatched = SqlSchema.findAll({
        Request: SessionId,
        Result: Schema.Unknown,
        execute: (sessionId) =>
          sql`
            SELECT p.message_id AS id, p.cursor, p.message_id AS "messageId", u.update_json AS message
            FROM prompts p
            JOIN session_updates u ON u.session_id = p.session_id AND u.cursor = p.cursor
            WHERE p.session_id = ${sessionId}
              AND p.dispatched_at IS NULL AND p.dropped_at IS NULL
            ORDER BY p.cursor
          `
      })

      const findNext = SqlSchema.findOneOption({
        Request: SessionId,
        Result: RawPromptRow,
        execute: (sessionId) =>
          sql`
            SELECT p.cursor, p.message_id AS "messageId", u.update_json AS message
            FROM prompts p
            JOIN session_updates u ON u.session_id = p.session_id AND u.cursor = p.cursor
            JOIN sessions s ON s.id = p.session_id
            WHERE p.session_id = ${sessionId} AND s.state = 'idle' AND s.closed_at IS NULL
              AND ${promptWaits(sql)}
            ORDER BY p.cursor
            LIMIT 1
          `
      })

      const markDispatched = SqlSchema.void({
        Request: Schema.Struct({
          sessionId: SessionId,
          cursor: SessionUpdateEnvelope.fields.cursor,
          dispatchCursor: SessionUpdateEnvelope.fields.cursor,
          at: Timestamp
        }),
        execute: ({ sessionId, cursor, dispatchCursor, at }) =>
          sql`
            UPDATE prompts SET dispatched_at = ${at}, dispatch_cursor = ${dispatchCursor}
            WHERE session_id = ${sessionId} AND cursor = ${cursor}
          `
      })

      const findTurnStart = SqlSchema.findOneOption({
        Request: Schema.Struct({ sessionId: SessionId, offset: Schema.Natural }),
        Result: Schema.Struct({ cursor: Schema.NullOr(SessionUpdateEnvelope.fields.cursor) }),
        execute: ({ sessionId, offset }) =>
          sql`SELECT dispatch_cursor AS cursor FROM prompts
            WHERE session_id = ${sessionId} AND dispatched_at IS NOT NULL
            ORDER BY cursor LIMIT 1 OFFSET ${offset}`
      })

      const dropPromptRow = SqlSchema.findOneOption({
        Result: Schema.Struct({ id: UserMessageId }),
        Request: Schema.Struct({ sessionId: SessionId, messageId: UserMessageId, at: Timestamp }),
        execute: ({ sessionId, messageId, at }) => sql`
          UPDATE prompts SET dropped_at = ${at} WHERE session_id = ${sessionId}
          AND message_id = ${messageId} AND dispatched_at IS NULL AND dropped_at IS NULL
          RETURNING message_id AS id
        `
      })
      const dropPrompt = Effect.fn("UpdateLog.dropPrompt")(
        function* (sessionId: SessionId, messageId: UserMessageId) {
          const at = yield* Clock.currentTimeMillis
          const dropped = yield* dropPromptRow({ sessionId, messageId, at })
          if (Option.isSome(dropped))
            yield* log.appendExisting(sessionId, droppedPromptsNotice([messageId]), at)
        },
        committed,
        Effect.catchTags(storeFailures("UpdateLog.dropPrompt"))
      )

      const failPendingWorkflowPrompts = SqlSchema.findAll({
        Request: Schema.Struct({ sessionId: SessionId, at: Timestamp }),
        Result: Schema.Struct({ id: UserMessageId }),
        execute: ({ sessionId, at }) => sql`
          UPDATE prompts SET dropped_at = ${at}, workflow_failure = 1
          WHERE session_id = ${sessionId} AND dispatched_at IS NULL AND dropped_at IS NULL
            AND EXISTS (
              SELECT 1 FROM session_updates u WHERE u.session_id = prompts.session_id AND u.cursor = prompts.cursor
                AND json_valid(u.update_json) AND json_extract(u.update_json, '$.origin.type') = 'workflow'
            )
          RETURNING message_id AS id
        `
      })
      const failWorkflowPrompts = Effect.fn("UpdateLog.failWorkflowPrompts")(
        function* (sessionId: SessionId) {
          const at = yield* Clock.currentTimeMillis
          const dropped = yield* failPendingWorkflowPrompts({ sessionId, at })
          if (dropped.length > 0)
            yield* log.appendExisting(
              sessionId,
              droppedPromptsNotice(dropped.map(({ id }) => id)),
              at
            )
        },
        committed,
        Effect.catchTags(storeFailures("UpdateLog.failWorkflowPrompts"))
      )

      const turnStart = (sessionId: SessionId, turn: number) =>
        findTurnStart({ sessionId, offset: turn - 1 }).pipe(
          Effect.map(Option.flatMap(({ cursor }) => Option.fromNullishOr(cursor))),
          Effect.catchTags(storeFailures("UpdateLog.turnStart"))
        )

      const markDropped = SqlSchema.void({
        Request: Schema.Struct({
          sessionId: SessionId,
          cursor: SessionUpdateEnvelope.fields.cursor,
          at: Timestamp
        }),
        execute: ({ sessionId, cursor, at }) =>
          sql`
            UPDATE prompts SET dropped_at = ${at}
            WHERE session_id = ${sessionId} AND cursor = ${cursor}
          `
      })

      const findAnyUndispatched = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ found: Schema.Literal(1) }),
        execute: (sessionId) =>
          sql`
            SELECT 1 AS found FROM prompts p
            WHERE p.session_id = ${sessionId} AND ${promptWaits(sql)}
            LIMIT 1
          `
      })

      const append = Effect.fn("UpdateLog.append")(
        function* (sessionId: SessionId, update: LoggedUpdate) {
          return yield* log.append(sessionId, update, yield* Clock.currentTimeMillis)
        },
        committed,
        Effect.catchTags(storeFailures("UpdateLog.append"))
      )

      const appendUserMessage = Effect.fn("UpdateLog.appendUserMessage")(
        function* (message: NewUserMessage, options?: { readonly closing?: boolean }) {
          const { sessionId, messageId, idempotencyKey: key } = message
          if (key !== undefined) {
            const existing = yield* findByKey({
              sessionId,
              key,
              scope: keyScopeOf(message.origin)
            })
            if (Option.isSome(existing)) {
              const repeated: AppendedUserMessage = { duplicate: true, ...existing.value }
              return repeated
            }
          }
          if (options?.closing === true || Option.isSome(yield* findClosed(sessionId))) {
            return yield* new SessionClosed({ sessionId })
          }
          // Checked only now, so that a retry is answered whatever it carries.
          const envelope = yield* log.enqueuePrompt(
            sessionId,
            messageId,
            message.content,
            key,
            yield* Clock.currentTimeMillis,
            message.origin
          )
          const appended: AppendedUserMessage = {
            duplicate: false,
            messageId,
            cursor: envelope.cursor,
            envelope
          }
          return appended
        },
        committed,
        Effect.catchTags(storeFailures("UpdateLog.appendUserMessage"))
      )

      const listUndispatched = Effect.fn("UpdateLog.listUndispatched")(
        function* (sessionId: SessionId) {
          const rows = yield* findUndispatched(sessionId)
          return (yield* readableRows("Prompt", PromptRow)(rows)).map(toPrompt)
        },
        Effect.catchTags(storeFailures("UpdateLog.listUndispatched"))
      )

      const hasUndispatched = Effect.fn("UpdateLog.hasUndispatched")(
        function* (sessionId: SessionId) {
          return Option.isSome(yield* findAnyUndispatched(sessionId))
        },
        Effect.catchTags(storeFailures("UpdateLog.hasUndispatched"))
      )

      const dispatchNext = Effect.fn("UpdateLog.dispatchNext")(
        function* (sessionId: SessionId) {
          const at = yield* Clock.currentTimeMillis
          while (true) {
            const next = yield* findNext(sessionId)
            if (Option.isNone(next)) return Option.none<DispatchedPrompt>()
            const { cursor } = next.value
            const prompt = yield* Schema.decodeUnknownEffect(PromptRow)(next.value).pipe(
              Effect.asSome,
              Effect.catchTag("SchemaError", () => Effect.succeedNone)
            )
            if (Option.isNone(prompt)) {
              // Only where it is. What is in the row is the engineer's.
              yield* Effect.logError(
                `UpdateLog: the prompt at cursor ${cursor} of session ${sessionId} could not be read`
              )
              yield* markDropped({ sessionId, cursor, at })
              yield* log.appendExisting(sessionId, unreadablePromptNotice, at)
              continue
            }
            const envelope = yield* log.appendExisting(
              sessionId,
              { sessionUpdate: "state_update", state: "running" },
              at
            )
            yield* markDispatched({ sessionId, cursor, dispatchCursor: envelope.cursor, at })
            const { origin } = prompt.value.message
            return Option.some<DispatchedPrompt>({
              ...toPrompt(prompt.value),
              ...(origin === undefined ? {} : { origin }),
              envelope
            })
          }
        },
        committed,
        Effect.catchTags(storeFailures("UpdateLog.dispatchNext"))
      )

      const dropUndispatched = Effect.fn("UpdateLog.dropUndispatched")(
        function* (sessionId: SessionId, includeEvents?: boolean) {
          return yield* log.dropPrompts(sessionId, yield* Clock.currentTimeMillis, includeEvents)
        },
        committed,
        Effect.catchTags(storeFailures("UpdateLog.dropUndispatched"))
      )

      const readRange = Effect.fnUntraced(function* (
        sessionId: SessionId,
        options: SessionUpdateRange
      ) {
        const rows = yield* findRange({ ...options, sessionId })
        return yield* Effect.forEach(rows, (row) => decodeRow(sessionId, row))
      })

      const read = Effect.fn("UpdateLog.read")(
        readRange,
        Effect.catchTags(storeFailures("UpdateLog.read"))
      )

      const readToolUpdates = Effect.fn("UpdateLog.readToolUpdates")(
        function* (sessionId: SessionId, afterCursor: number, throughCursor: number) {
          const rows = yield* findRange({ sessionId, afterCursor, throughCursor, limit: 1000 })
          return yield* Effect.forEach(rows, (row) => decodeRow(sessionId, row))
        },
        Effect.catchTags(storeFailures("UpdateLog.readToolUpdates"))
      )

      const readPage = Effect.fn("UpdateLog.readPage")(
        function* (sessionId: SessionId, options: SessionUpdateRange) {
          const head = yield* findLatestCursor(sessionId)
          if (Option.isNone(head)) return yield* new SessionNotFound({ sessionId })
          const updates = yield* readRange(sessionId, options)
          return { updates, headCursor: head.value.cursor }
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("UpdateLog.readPage"))
      )

      const latestCursor = Effect.fn("UpdateLog.latestCursor")(
        function* (sessionId: SessionId) {
          const row = yield* findLatestCursor(sessionId)
          return Option.isSome(row) ? row.value.cursor : 0
        },
        Effect.catchTags(storeFailures("UpdateLog.latestCursor"))
      )

      return UpdateLog.of({
        append,
        appendUserMessage,
        listUndispatched,
        hasUndispatched,
        dispatchNext,
        turnStart,
        dropPrompt,
        failWorkflowPrompts,
        dropUndispatched,
        read,
        readToolUpdates,
        readPage,
        latestCursor
      })
    })
  )
}
