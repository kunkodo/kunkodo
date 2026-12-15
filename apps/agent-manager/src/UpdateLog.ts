import {
  IdempotencyKey,
  Prompt,
  SessionClosed,
  SessionId,
  SessionNotFound,
  SessionState,
  SessionUpdate,
  SessionUpdateEnvelope,
  type SessionUpdatePage,
  SessionUpdateRange,
  type StoreError,
  Timestamp,
  UserMessageId
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

/** What `appendUserMessage` takes. */
export const NewUserMessage = Schema.Struct({
  sessionId: SessionId,
  messageId: UserMessageId,
  content: Prompt,
  idempotencyKey: Schema.optionalKey(IdempotencyKey)
})
export type NewUserMessage = typeof NewUserMessage.Type

/**
 * What `appendUserMessage` did. A repeated key appends nothing and returns
 * the message id the key first inserted.
 */
export type AppendedUserMessage =
  | {
      readonly duplicate: false
      readonly messageId: UserMessageId
      readonly envelope: SessionUpdateEnvelope
    }
  | { readonly duplicate: true; readonly messageId: UserMessageId }

// An envelope as its row. Its decoded type is `SessionUpdateEnvelope`.
const StoredUpdate = Schema.fromJsonString(SessionUpdate)
const EnvelopeRow = Schema.Struct({
  cursor: SessionUpdateEnvelope.fields.cursor,
  timestamp: Timestamp,
  update: StoredUpdate
})

const Cursor = Schema.Struct({ cursor: Schema.Natural })

/**
 * The per-session update log, which is the session's transcript.
 *
 * Each update gets the session's next cursor: 1, 2, 3 and so on, with no gaps,
 * however many appends run at once. `append` returns once the update is
 * committed, so a caller that publishes what `append` returned never
 * publishes an update a replay could not produce. Rows are never changed or
 * deleted.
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
      update: SessionUpdate
    ): Effect.Effect<SessionUpdateEnvelope, SessionNotFound | SessionClosed | StoreError>
    /**
     * Appends a prompt as a `user_message`. With an idempotency key, the key
     * and the message are written in one transaction, and a retry with the
     * same key in the same session appends nothing and returns the first
     * message id, whatever content the retry carries.
     */
    appendUserMessage(
      message: NewUserMessage
    ): Effect.Effect<AppendedUserMessage, SessionNotFound | SessionClosed | StoreError>
    /**
     * Up to `limit` updates with a cursor greater than `afterCursor` (default 0),
     * in cursor order. A session with no updates, or no such session, gives
     * an empty array.
     */
    read(
      sessionId: SessionId,
      options: SessionUpdateRange
    ): Effect.Effect<ReadonlyArray<SessionUpdateEnvelope>, StoreError>
    /** Catch-up for ReadSessionUpdates. Read the page and head in one snapshot. */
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

      const headSql = sql`COALESCE((SELECT MAX(u.cursor) FROM session_updates u WHERE u.session_id = s.id), 0)`

      // One statement reads the last cursor and inserts the next, and it
      // inserts nothing when the session does not exist.
      const insertNext = SqlSchema.findOneOption({
        Request: Schema.Struct({
          sessionId: SessionId,
          timestamp: Timestamp,
          update: StoredUpdate
        }),
        Result: EnvelopeRow,
        execute: ({ sessionId, timestamp, update }) =>
          sql`
            INSERT INTO session_updates (session_id, cursor, timestamp, update_json)
            SELECT s.id, ${headSql} + 1, ${timestamp}, ${update}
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

      const findRange = SqlSchema.findAll({
        Request: Schema.Struct({
          sessionId: SessionId,
          ...SessionUpdateRange.fields
        }),
        Result: EnvelopeRow,
        execute: ({ sessionId, afterCursor, limit }) =>
          sql`
            SELECT cursor, timestamp, update_json AS "update"
            FROM session_updates
            WHERE session_id = ${sessionId} AND cursor > ${afterCursor ?? 0}
            ORDER BY cursor
            LIMIT ${limit}
          `
      })

      const findLatestCursor = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Cursor,
        execute: (sessionId) =>
          sql`SELECT ${headSql} AS cursor FROM sessions s WHERE s.id = ${sessionId}`
      })

      const findClosed = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ closedAt: Timestamp }),
        execute: (id) =>
          sql`SELECT closed_at AS "closedAt" FROM sessions WHERE id = ${id} AND closed_at IS NOT NULL`
      })

      const findPromptKey = SqlSchema.findOneOption({
        Request: Schema.Struct({ sessionId: SessionId, key: IdempotencyKey }),
        Result: Schema.Struct({ messageId: UserMessageId }),
        execute: ({ sessionId, key }) =>
          sql`
            SELECT message_id AS "messageId" FROM prompt_keys
            WHERE session_id = ${sessionId} AND idempotency_key = ${key}
          `
      })

      const insertPromptKey = SqlSchema.void({
        Request: Schema.Struct({
          sessionId: SessionId,
          key: IdempotencyKey,
          messageId: UserMessageId,
          createdAt: Timestamp
        }),
        execute: ({ sessionId, key, messageId, createdAt }) =>
          sql`
            INSERT INTO prompt_keys (session_id, idempotency_key, message_id, created_at)
            VALUES (${sessionId}, ${key}, ${messageId}, ${createdAt})
          `
      })

      // Runs in the caller's transaction.
      const appendAt = Effect.fnUntraced(function* (
        sessionId: SessionId,
        update: SessionUpdate,
        timestamp: number
      ) {
        if (
          update.sessionUpdate === "user_message" &&
          Option.isSome(yield* findClosed(sessionId))
        ) {
          return yield* new SessionClosed({ sessionId })
        }
        const row = yield* insertNext({ sessionId, timestamp, update })
        if (Option.isNone(row)) return yield* new SessionNotFound({ sessionId })
        if (update.sessionUpdate === "state_update") {
          yield* setSessionState({ sessionId, state: update.state, at: timestamp })
        }
        return row.value
      })

      const append = Effect.fn("UpdateLog.append")(
        function* (sessionId: SessionId, update: SessionUpdate) {
          return yield* appendAt(sessionId, update, yield* Clock.currentTimeMillis)
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("UpdateLog.append"))
      )

      const appendUserMessage = Effect.fn("UpdateLog.appendUserMessage")(
        function* (message: NewUserMessage) {
          const { sessionId, messageId, content, idempotencyKey: key } = message
          if (key !== undefined) {
            const existing = yield* findPromptKey({ sessionId, key })
            if (Option.isSome(existing)) {
              const repeated: AppendedUserMessage = {
                duplicate: true,
                messageId: existing.value.messageId
              }
              return repeated
            }
          }
          // Historical user_message patches may clear their content. A new
          // prompt has the stricter RPC contract, checked after deduplication.
          yield* Schema.encodeEffect(Prompt)(content)
          const now = yield* Clock.currentTimeMillis
          const envelope = yield* appendAt(
            sessionId,
            { sessionUpdate: "user_message", messageId, content },
            now
          )
          if (key !== undefined) {
            yield* insertPromptKey({ sessionId, key, messageId, createdAt: now })
          }
          const appended: AppendedUserMessage = { duplicate: false, messageId, envelope }
          return appended
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("UpdateLog.appendUserMessage"))
      )

      const read = Effect.fn("UpdateLog.read")(
        function* (sessionId: SessionId, options: SessionUpdateRange) {
          return yield* findRange({ ...options, sessionId })
        },
        Effect.catchTags(storeFailures("UpdateLog.read"))
      )

      const readPage = Effect.fn("UpdateLog.readPage")(
        function* (sessionId: SessionId, options: SessionUpdateRange) {
          const head = yield* findLatestCursor(sessionId)
          if (Option.isNone(head)) return yield* new SessionNotFound({ sessionId })
          const updates = yield* findRange({ ...options, sessionId })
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

      return UpdateLog.of({ append, appendUserMessage, read, readPage, latestCursor })
    })
  )
}
