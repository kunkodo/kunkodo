import { PgliteClient } from "@effect/sql-pglite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, layer } from "@effect/vitest"
import { Effect, type Layer } from "effect"
import { SqlClient } from "effect/sql"
import { runMigrations } from "../src/migrations.ts"

// The same migrations, on both of the Coordinator's dialects. PGlite runs
// Postgres in-process, so this needs no Postgres server (decision 0020).
const dialects: ReadonlyArray<readonly [string, Layer.Layer<SqlClient.SqlClient, unknown>]> = [
  ["SQLite", SqliteClient.layer({ filename: ":memory:" })],
  ["Postgres (PGlite)", PgliteClient.layer()]
]

for (const [name, client] of dialects) {
  layer(client, { timeout: 30_000 })(name, (it) => {
    it.effect("applies the migrations and stores a workstream", () =>
      Effect.gen(function* () {
        const applied = yield* runMigrations
        assert.deepStrictEqual(applied, [[1, "create_workstreams"]])

        const sql = yield* SqlClient.SqlClient
        yield* sql`
          INSERT INTO workstreams (id, title, data, created_at)
          VALUES ('01a2718d-00b2-7bb9-a482-104b4c7948ff', 'Scaffold', '{"epic":0}', '2026-12-14T00:00:00Z')
        `
        const rows = yield* sql<{
          title: string
          data: string
        }>`SELECT title, data FROM workstreams`
        assert.deepStrictEqual(rows, [{ title: "Scaffold", data: '{"epic":0}' }])

        // Running again is a no-op.
        assert.deepStrictEqual(yield* runMigrations, [])
      })
    )
  })
}
