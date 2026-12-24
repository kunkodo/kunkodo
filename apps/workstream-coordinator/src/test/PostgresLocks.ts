import { Effect, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"

/**
 * The advisory locks of the database that is connected to, one for each
 * session: whether it holds it or waits for it.
 */
export const locks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ granted: Schema.Boolean }),
    execute: () =>
      sql`
        SELECT granted FROM pg_locks
        WHERE locktype = 'advisory'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        ORDER BY granted DESC
      `
  })(undefined)
  return rows.map(({ granted }) => granted)
})

export const locksBecome = Effect.fnUntraced(function* (...expected: ReadonlyArray<boolean>) {
  while (String(yield* locks) !== String(expected)) yield* Effect.sleep("20 millis")
})

/** Ends the session that holds the lock, as a restart of Postgres does. */
export const endLockHolder = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    SELECT pg_terminate_backend(pid) FROM pg_locks
    WHERE locktype = 'advisory' AND granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  `
})
