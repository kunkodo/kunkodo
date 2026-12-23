import { ChangeCursor, SessionId, type StoreError } from "@kunkodo/protocol"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import type { CoordinatorLog } from "./CoordinatorConnection.ts"
import { storeFailures } from "./StoreFailure.ts"

/** Who reads the Coordinator's events, each from a cursor of its own (workflows 0009). */
const Reader = Schema.Literals(["sessions", "workflows"])
export type EventReader = typeof Reader.Type

const Key = Schema.Struct({ logId: Schema.String, reader: Reader })
const CursorRow = Schema.Struct({ cursor: Schema.Natural })
const Closure = Schema.Struct({ logId: Schema.String, sessionId: SessionId })

/**
 * What this Agent Manager has handled of the Coordinator's change log, kept
 * for each log apart (team-coordinator 0004, 0021): the cursor of each reader
 * of events, and which closed sessions the Coordinator knows are closed. With
 * another Coordinator, or its database made anew, both start afresh, and are
 * as they were when the log is back. What was kept before logs had an
 * identity is under none.
 */
export class CoordinatorEventStore extends Context.Service<
  CoordinatorEventStore,
  {
    /**
     * Where a reader goes on in the log it has connected to: after the last
     * event it handled there, or from the start in a log it has not read. A
     * cursor past the log's end is of what the log was before, as when a
     * backup of it was restored: nothing that was kept of it holds, for either
     * reader or for the closures.
     */
    resume(reader: EventReader, log: CoordinatorLog): Effect.Effect<number, StoreError>
    /** The reader's cursor in the log, or none when it has not read there. */
    cursor(reader: EventReader, logId: string): Effect.Effect<Option.Option<number>, StoreError>
    /** Whether the reader has read any log. */
    hasRead(reader: EventReader): Effect.Effect<boolean, StoreError>
    /**
     * Moves the reader on, only from where it left the cursor itself: it may
     * have been moved back meanwhile.
     */
    advance(
      reader: EventReader,
      logId: string,
      from: number,
      to: number
    ): Effect.Effect<void, StoreError>
    /**
     * Has the reader begin no later than after the cursor: true when it was
     * further on, or had not read there, and has to begin again.
     */
    moveBack(reader: EventReader, logId: string, to: number): Effect.Effect<boolean, StoreError>
    /** The closed sessions that the log's Coordinator has not confirmed. */
    pendingClosures(logId: string): Effect.Effect<ReadonlyArray<SessionId>, StoreError>
    closurePending(logId: string, id: SessionId): Effect.Effect<boolean, StoreError>
    markClosureReported(logId: string, id: SessionId): Effect.Effect<void, StoreError>
  }
>()("kunkodo/agent-manager/CoordinatorEventStore") {
  static readonly layer = Layer.effect(
    CoordinatorEventStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const find = SqlSchema.findOneOption({
        Request: Key,
        Result: CursorRow,
        execute: ({ logId, reader }) =>
          sql`SELECT cursor FROM coordinator_cursors WHERE log_id = ${logId} AND reader = ${reader}`
      })
      const findAny = SqlSchema.findOneOption({
        Request: Reader,
        Result: CursorRow,
        execute: (reader) =>
          sql`SELECT cursor FROM coordinator_cursors WHERE reader = ${reader} LIMIT 1`
      })
      const set = SqlSchema.void({
        Request: Schema.Struct({ ...Key.fields, cursor: Schema.Natural }),
        execute: ({ logId, reader, cursor }) => sql`
          INSERT INTO coordinator_cursors (log_id, reader, cursor)
          VALUES (${logId}, ${reader}, ${cursor})
          ON CONFLICT (log_id, reader) DO UPDATE SET cursor = excluded.cursor
        `
      })
      const move = SqlSchema.void({
        Request: Schema.Struct({ ...Key.fields, from: Schema.Natural, to: ChangeCursor }),
        execute: ({ logId, reader, from, to }) => sql`
          UPDATE coordinator_cursors SET cursor = ${to}
          WHERE log_id = ${logId} AND reader = ${reader} AND cursor = ${from}
        `
      })
      const forget = SqlSchema.void({
        Request: Schema.String,
        execute: (logId) => sql`UPDATE coordinator_cursors SET cursor = 0 WHERE log_id = ${logId}`
      })
      const forgetClosures = SqlSchema.void({
        Request: Schema.String,
        execute: (logId) => sql`DELETE FROM coordinator_closures WHERE log_id = ${logId}`
      })
      const unconfirmed = (logId: string) => sql`
        closed_at IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM coordinator_closures
          WHERE log_id = ${logId} AND session_id = sessions.id
        )
      `
      const pendingClosures = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ id: SessionId }),
        execute: (logId) => sql`SELECT id FROM sessions WHERE ${unconfirmed(logId)} ORDER BY id`
      })
      const pending = SqlSchema.findOneOption({
        Request: Closure,
        Result: Schema.Struct({ id: SessionId }),
        execute: ({ logId, sessionId }) =>
          sql`SELECT id FROM sessions WHERE id = ${sessionId} AND ${unconfirmed(logId)}`
      })
      const markReported = SqlSchema.void({
        Request: Closure,
        execute: ({ logId, sessionId }) => sql`
          INSERT INTO coordinator_closures (log_id, session_id) VALUES (${logId}, ${sessionId})
          ON CONFLICT (log_id, session_id) DO NOTHING
        `
      })

      const cursor = Effect.fn("CoordinatorEventStore.cursor")(
        function* (reader: EventReader, logId: string) {
          return Option.map(yield* find({ logId, reader }), (row) => row.cursor)
        },
        Effect.catchTags(storeFailures("CoordinatorEventStore.cursor"))
      )

      const resume = Effect.fn("CoordinatorEventStore.resume")(
        function* (reader: EventReader, { id: logId, headCursor }: CoordinatorLog) {
          const found = Option.getOrUndefined(yield* find({ logId, reader }))
          if (found === undefined) {
            yield* set({ logId, reader, cursor: 0 })
            return 0
          }
          if (headCursor === undefined || found.cursor <= headCursor) return found.cursor
          yield* Effect.logWarning(
            `The Coordinator's change log ends at ${headCursor}, before cursor ${found.cursor} read from it: it was restored or replaced. Its events are read again from the start.`
          )
          yield* forget(logId)
          yield* forgetClosures(logId)
          return 0
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("CoordinatorEventStore.resume"))
      )

      const moveBack = Effect.fn("CoordinatorEventStore.moveBack")(
        function* (reader: EventReader, logId: string, to: number) {
          const found = yield* find({ logId, reader })
          if (Option.isSome(found) && found.value.cursor <= to) return false
          yield* set({ logId, reader, cursor: to })
          return true
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("CoordinatorEventStore.moveBack"))
      )

      return CoordinatorEventStore.of({
        resume,
        cursor,
        moveBack,
        hasRead: (reader) =>
          findAny(reader).pipe(
            Effect.map(Option.isSome),
            Effect.catchTags(storeFailures("CoordinatorEventStore.hasRead"))
          ),
        advance: (reader, logId, from, to) =>
          move({ logId, reader, from, to }).pipe(
            Effect.catchTags(storeFailures("CoordinatorEventStore.advance"))
          ),
        pendingClosures: (logId) =>
          pendingClosures(logId).pipe(
            Effect.map((rows) => rows.map(({ id }) => id)),
            Effect.catchTags(storeFailures("CoordinatorEventStore.pendingClosures"))
          ),
        closurePending: (logId, sessionId) =>
          pending({ logId, sessionId }).pipe(
            Effect.map(Option.isSome),
            Effect.catchTags(storeFailures("CoordinatorEventStore.closurePending"))
          ),
        markClosureReported: (logId, sessionId) =>
          markReported({ logId, sessionId }).pipe(
            Effect.catchTags(storeFailures("CoordinatorEventStore.markClosureReported"))
          )
      })
    })
  )
}
