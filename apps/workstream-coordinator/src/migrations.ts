import { Effect } from "effect"
import { Migrator, SqlClient } from "effect/sql"

/**
 * The Coordinator's migrations. One set serves both of its dialects, SQLite
 * for the solo Coordinator and Postgres for a team (decision 0020), so they
 * keep to portable SQL: ids are TEXT UUIDv7, JSON goes in TEXT columns and
 * is decoded with Schema, timestamps are ISO-8601 TEXT. Where a dialect
 * really differs, branch with `sql.onDialectOrElse`. They only go forward.
 */
export const migrations = Migrator.fromRecord({
  "0001_create_workstreams": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      CREATE TABLE workstreams (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `
  })
})

/**
 * Runs the migrations on whichever `SqlClient` is provided. Effect's
 * generic Migrator, rather than a driver's, so the same code runs on both
 * dialects.
 */
export const runMigrations = Migrator.make({})({ loader: migrations })
