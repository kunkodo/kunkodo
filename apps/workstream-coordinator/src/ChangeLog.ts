import {
  Change,
  ChangeCursor,
  type ChangeEnvelope,
  ChangeLogId,
  type ChangePage,
  ChangeRange,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

/** The `change_json` column: a change in its encoded form. */
const StoredChange = Schema.fromJsonString(Change)

const ChangeRow = Schema.Struct({
  cursor: ChangeCursor,
  timestamp: Timestamp,
  change: StoredChange
})

/**
 * A page also ends before its changes pass this many bytes of UTF-8, unless
 * the first alone does: too large a message fails every call on the
 * connection. The reader asks again from its cursor.
 */
export const maxPageBytes = 8 * 1024 * 1024

/** What an envelope and its framing add to a change, at most, in a page. */
export const envelopeBytes = 128

/**
 * The most bytes one change may take, encoded. The protocol's limits on texts,
 * links and references keep the largest entry or workstream under it (see
 * `ChangeLog.test.ts`), so a page always fits at least one change with room
 * to spare.
 */
export const maxChangeBytes = 4 * 1024 * 1024

const utf8 = new TextEncoder()

/**
 * Runs a store write in a transaction of its own, and dies inside another.
 * Subscribers are woken as soon as a write returns, so it must be committed
 * by then: inside a caller's transaction it would only be a savepoint.
 *
 * On Postgres it first locks the change log, so that writes run one at a
 * time there too, as they do on SQLite: each takes the next cursor, with no
 * gap and no clash, and sees the idempotency keys of the writes before it.
 */
export const ownTransaction =
  (sql: SqlClient.SqlClient) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(sql.transactionService).pipe(
      Effect.flatMap((enclosing) =>
        Option.isSome(enclosing)
          ? Effect.die(new Error("A store write was called inside a transaction"))
          : sql.withTransaction(
              sql
                .onDialectOrElse({
                  pg: () => sql`LOCK TABLE changes IN EXCLUSIVE MODE`.pipe(Effect.asVoid),
                  orElse: () => Effect.void
                })
                .pipe(Effect.andThen(self))
            )
      )
    )

/** Appends to the change log, in the calling store's transaction. */
export const makeAppendChange = (sql: SqlClient.SqlClient) => {
  // One statement reads the last cursor and inserts the next. The casts let
  // Postgres type the parameters of an INSERT … SELECT.
  const insertNext = SqlSchema.findOne({
    Request: Schema.Struct({ timestamp: Timestamp, change: Schema.String }),
    Result: ChangeRow,
    execute: ({ timestamp, change }) =>
      sql`
        INSERT INTO changes (cursor, created_at, change_json)
        SELECT COALESCE(MAX(cursor), 0) + 1, CAST(${timestamp} AS BIGINT), CAST(${change} AS TEXT)
        FROM changes
        RETURNING cursor, created_at AS "timestamp", change_json AS change
      `
  })
  /** Returns it as `read` will: decoded from the stored row. */
  return Effect.fnUntraced(function* (change: Change, timestamp: number) {
    const encoded = yield* Schema.encodeEffect(StoredChange)(change)
    const bytes = utf8.encode(encoded).length
    // The protocol's limits rule this out, so it is a bug: a defect.
    if (bytes > maxChangeBytes) {
      return yield* Effect.die(new Error(`A change of ${bytes} bytes is over the limit`))
    }
    // RETURNING always has the one row inserted.
    return yield* insertNext({ timestamp, change: encoded }).pipe(
      Effect.catchTag("NoSuchElementError", Effect.die)
    )
  })
}

/**
 * The Coordinator's change log, read. Each change has the next cursor: 1, 2, 3
 * and so on with no gaps, across the whole Coordinator. Rows are never changed
 * or deleted (the migration's triggers refuse it). Writes are in
 * `WorkstreamStore`, each in one transaction with the rows it describes.
 */
export class ChangeLog extends Context.Service<
  ChangeLog,
  {
    /** Which log this is: its database's, the same for good (team-coordinator 0004). */
    readonly id: ChangeLogId
    /**
     * Up to `limit` changes with a cursor greater than `afterCursor` (default
     * 0), in cursor order. A change that cannot be decoded fails the read: the
     * log is the whole record, so a client must not pass over it.
     */
    read(range: ChangeRange): Effect.Effect<ReadonlyArray<ChangeEnvelope>, StoreError>
    /** The cursor of the last change, or 0. */
    readonly readHead: Effect.Effect<number, StoreError>
    /** `read`, and the log's head, from one snapshot, with the log's id. */
    readPage(range: ChangeRange): Effect.Effect<ChangePage, StoreError>
  }
>()("kunkodo/workstream-coordinator/ChangeLog") {
  static readonly layer = Layer.effect(
    ChangeLog,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const findId = SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ id: ChangeLogId }),
        execute: () => sql`SELECT id FROM change_log`
      })
      // Its migration wrote the one row.
      const { id } = yield* findId(undefined).pipe(
        Effect.catchTags({ NoSuchElementError: Effect.die, ...storeFailures("ChangeLog.id") })
      )

      // `upTo` bounds the page by a head read in the same transaction: on
      // Postgres, under READ COMMITTED, a write committed between the two
      // statements would otherwise show past it.
      const findRange = SqlSchema.findAll({
        Request: Schema.Struct({
          ...ChangeRange.fields,
          upTo: Schema.optionalKey(Schema.Natural)
        }),
        Result: ChangeRow,
        execute: ({ afterCursor, limit, upTo }) =>
          sql`
            SELECT cursor, "timestamp", change FROM (
              SELECT page.*,
                     SUM(OCTET_LENGTH(page.change) + ${envelopeBytes})
                       OVER (ORDER BY page.cursor ROWS UNBOUNDED PRECEDING) AS size,
                     ROW_NUMBER() OVER (ORDER BY page.cursor) AS position
              FROM (
                SELECT cursor, created_at AS "timestamp", change_json AS change
                FROM changes
                WHERE cursor > ${afterCursor ?? 0}
                ${upTo === undefined ? sql.literal("") : sql`AND cursor <= ${upTo}`}
                ORDER BY cursor
                LIMIT ${limit}
              ) AS page
            ) AS sized
            WHERE size <= ${maxPageBytes} OR position = 1
            ORDER BY cursor
          `
      })

      const findHead = SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ head: Schema.Natural }),
        execute: () => sql`SELECT COALESCE(MAX(cursor), 0) AS head FROM changes`
      })(undefined).pipe(
        Effect.map(({ head }) => head),
        // An aggregate always has a row.
        Effect.catchTag("NoSuchElementError", Effect.die)
      )

      const read = Effect.fn("ChangeLog.read")(
        function* (range: ChangeRange) {
          return yield* findRange(range)
        },
        Effect.catchTags(storeFailures("ChangeLog.read"))
      )

      const readPage = Effect.fn("ChangeLog.readPage")(
        function* (range: ChangeRange) {
          const head = yield* findHead
          const changes = yield* findRange({ ...range, upTo: head })
          return { changeLogId: id, changes, headCursor: head }
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("ChangeLog.readPage"))
      )

      const readHead = findHead.pipe(
        Effect.catchTags(storeFailures("ChangeLog.readHead")),
        Effect.withSpan("ChangeLog.readHead")
      )

      return ChangeLog.of({ id, read, readHead, readPage })
    })
  )
}
