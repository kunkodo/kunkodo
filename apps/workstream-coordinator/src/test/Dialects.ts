import { PgliteClient } from "@effect/sql-pglite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import type { Layer } from "effect"
import type { SqlClient } from "effect/sql"

/**
 * The Coordinator's two dialects, each in memory: SQLite, and Postgres
 * through PGlite, which runs in-process, so no Postgres server is needed
 * (decision 0020). Build one per test.
 */
export const dialects: ReadonlyArray<readonly [string, Layer.Layer<SqlClient.SqlClient, unknown>]> =
  [
    ["SQLite", SqliteClient.layer({ filename: ":memory:" })],
    ["Postgres (PGlite)", PgliteClient.layer()]
  ]
