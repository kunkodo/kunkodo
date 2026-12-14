import { Effect } from "effect"
import { Migrator, SqlClient } from "effect/sql"

/**
 * The Agent Manager's schema migrations, run in id order on startup. They
 * only go forward (decision 0020). Add each new one under the next id.
 */
export const migrations = Migrator.fromRecord({
  "0001_create_meta": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `
  })
})
