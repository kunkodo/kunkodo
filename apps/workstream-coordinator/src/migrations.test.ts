import { PgliteClient } from "@effect/sql-pglite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, layer } from "@effect/vitest"
import { Effect, type Layer, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { runMigrations } from "./migrations.ts"

// The same migrations, on both of the Coordinator's dialects. PGlite runs
// Postgres in-process, so this needs no Postgres server (decision 0020).
const dialects: ReadonlyArray<readonly [string, Layer.Layer<SqlClient.SqlClient, unknown>]> = [
  ["SQLite", SqliteClient.layer({ filename: ":memory:" })],
  ["Postgres (PGlite)", PgliteClient.layer()]
]

// The migrator's bookkeeping table: one row per applied migration.
const AppliedMigration = Schema.Struct({ migration_id: Schema.Int, name: Schema.String })

for (const [name, client] of dialects) {
  layer(client, { timeout: 30_000 })(name, (it) => {
    it.effect("runs the migrator and creates its bookkeeping table", () =>
      Effect.gen(function* () {
        // No migrations yet, so nothing is applied.
        assert.deepStrictEqual(yield* runMigrations, [])

        // The table exists (the query would fail otherwise) and is empty.
        const sql = yield* SqlClient.SqlClient
        const applied = SqlSchema.findAll({
          Request: Schema.Void,
          Result: AppliedMigration,
          execute: () => sql`SELECT migration_id, name FROM effect_sql_migrations`
        })
        assert.deepStrictEqual(yield* applied(undefined), [])

        // Running again is a no-op.
        assert.deepStrictEqual(yield* runMigrations, [])
      })
    )
  })
}
