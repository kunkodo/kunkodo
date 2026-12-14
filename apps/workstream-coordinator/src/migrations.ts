import { Migrator } from "effect/sql"

/**
 * The Coordinator's migrations. There are none yet. One set serves both of
 * its dialects, SQLite for the solo Coordinator and Postgres for a team
 * (decision 0020), so they keep to portable SQL: ids are TEXT UUIDv7, JSON
 * goes in TEXT columns and is decoded with Schema, timestamps are ISO-8601
 * TEXT. Where a dialect really differs, branch with `sql.onDialectOrElse`.
 * They only go forward: add each one under the next id, as
 * `"0001_<name>": Effect.gen(…)`.
 */
export const migrations = Migrator.fromRecord({})

/**
 * Runs the migrations on whichever `SqlClient` is provided. Effect's
 * generic Migrator, rather than a driver's, so the same code runs on both
 * dialects.
 */
export const runMigrations = Migrator.make({})({ loader: migrations })
