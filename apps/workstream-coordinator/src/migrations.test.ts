import { assert, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { runMigrations } from "./migrations.ts"
import { dialects } from "./test/Dialects.ts"

// The migrator's bookkeeping table: one row per applied migration.
const AppliedMigration = Schema.Struct({ migration_id: Schema.Int, name: Schema.String })

// The same migrations, on both of the Coordinator's dialects.
for (const [name, client] of dialects) {
  layer(client, { buildPerTest: true, timeout: 30_000 })(name, (it) => {
    it.effect("applies every migration once", () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* runMigrations, [[1, "workstreams"]])
        const sql = yield* SqlClient.SqlClient
        const applied = SqlSchema.findAll({
          Request: Schema.Void,
          Result: AppliedMigration,
          execute: () => sql`SELECT migration_id, name FROM effect_sql_migrations`
        })
        assert.deepStrictEqual(yield* applied(undefined), [
          { migration_id: 1, name: "workstreams" }
        ])
        // Running again is a no-op.
        assert.deepStrictEqual(yield* runMigrations, [])
      })
    )

    it.effect("refuses to change, replace, delete or truncate an entry or a change", () =>
      Effect.gen(function* () {
        yield* runMigrations
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1700000000000, '{}')`
        // A second change with no entry, so that a replacing entry could name it.
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (2, 1700000000001, '{}')`
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES ('w', 't', '', 'backlog', '[]', 1, 1)
        `
        yield* sql`
          INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
          VALUES ('e', 'w', 'note', 1, '{}')
        `
        for (const statement of [
          sql`UPDATE entries SET entry_json = '[]'`,
          sql`DELETE FROM entries`,
          sql`UPDATE changes SET change_json = '[]'`,
          sql`DELETE FROM changes`,
          ...sql.onDialectOrElse({
            pg: () => [
              sql`TRUNCATE entries`,
              sql`TRUNCATE changes CASCADE`,
              sql`
                INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 2, '[]')
                ON CONFLICT (cursor) DO UPDATE SET change_json = excluded.change_json
              `,
              sql`
                INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
                VALUES ('e', 'w', 'note', 1, '[]')
                ON CONFLICT (id) DO UPDATE SET entry_json = excluded.entry_json
              `
            ],
            orElse: () => [
              sql`INSERT OR REPLACE INTO changes (cursor, created_at, change_json) VALUES (1, 2, '[]')`,
              sql`
                INSERT OR REPLACE INTO entries (id, workstream_id, kind, cursor, entry_json)
                VALUES ('e', 'w', 'note', 1, '[]')
              `,
              sql`
                INSERT OR REPLACE INTO entries (id, workstream_id, kind, cursor, entry_json)
                VALUES ('other', 'w', 'note', 1, '[]')
              `,
              sql`REPLACE INTO changes (cursor, created_at, change_json) VALUES (1, 2, '[]')`,
              sql`
                INSERT OR REPLACE INTO entries (rowid, id, workstream_id, kind, cursor, entry_json)
                VALUES (1, 'other', 'w', 'note', 2, '[]')
              `,
              sql`
                REPLACE INTO entries (_rowid_, id, workstream_id, kind, cursor, entry_json)
                VALUES (1, 'other', 'w', 'note', 2, '[]')
              `
            ]
          })
        ]) {
          const error = yield* Effect.flip(statement)
          assert.match(String(error.reason.cause), /rows are never changed/)
        }
        const Row = Schema.Struct({ created_at: Schema.Number, entry_json: Schema.String })
        const rows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Row,
          execute: () =>
            sql`SELECT c.created_at, e.entry_json FROM entries e JOIN changes c ON c.cursor = e.cursor`
        })(undefined)
        // A millisecond timestamp past 32 bits comes back as a number on both.
        assert.deepStrictEqual(rows, [{ created_at: 1700000000000, entry_json: "{}" }])
      })
    )
  })
}
