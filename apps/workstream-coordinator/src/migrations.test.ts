import { assert, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Migrator, SqlClient, SqlSchema } from "effect/sql"
import { migrationSteps, runMigrations } from "./migrations.ts"
import { dialects } from "./test/Dialects.ts"

// The migrator's bookkeeping table: one row per applied migration.
const AppliedMigration = Schema.Struct({ migration_id: Schema.Int, name: Schema.String })

// The same migrations, on both of the Coordinator's dialects.
for (const [name, client] of dialects) {
  layer(client, { buildPerTest: true })(name, (it) => {
    it.effect("upgrades a Coordinator on migration 0001 and applies each migration once", () =>
      Effect.gen(function* () {
        const runV1 = Migrator.make({})({
          loader: Migrator.fromRecord({ "0001_workstreams": migrationSteps["0001_workstreams"] })
        })
        assert.deepStrictEqual(yield* runV1, [[1, "workstreams"]])
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}')`
        assert.deepStrictEqual(yield* runMigrations, [
          [2, "session_detachments"],
          [3, "checker_sessions"],
          [4, "events"]
        ])
        const applied = SqlSchema.findAll({
          Request: Schema.Void,
          Result: AppliedMigration,
          execute: () =>
            sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`
        })
        assert.deepStrictEqual(yield* applied(undefined), [
          { migration_id: 1, name: "workstreams" },
          { migration_id: 2, name: "session_detachments" },
          { migration_id: 3, name: "checker_sessions" },
          { migration_id: 4, name: "events" }
        ])
        const cursors = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ cursor: Schema.Int }),
          execute: () => sql`SELECT cursor FROM changes`
        })(undefined)
        assert.deepStrictEqual(cursors, [{ cursor: 1 }])
        // Running again is a no-op.
        assert.deepStrictEqual(yield* runMigrations, [])
      })
    )

    it.effect("fills in each session's last detach from the change log", () =>
      Effect.gen(function* () {
        const first = Migrator.make({})({
          loader: Migrator.fromRecord({ "0001_workstreams": migrationSteps["0001_workstreams"] })
        })
        yield* first
        const sql = yield* SqlClient.SqlClient
        const change = (cursor: number, json: object) =>
          sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (${cursor}, ${cursor * 10}, ${JSON.stringify(json)})`
        const [a, b] = [
          "01a28d6d-51b4-7691-9683-4d6a4c07cf35",
          "01a28d6d-51b4-7691-9683-4d6a4c07cf36"
        ]
        const w = "01a28c92-e3d4-75c9-ad5b-5d05d75f3805"
        yield* change(1, { type: "session_detached", sessionId: a, workstreamId: w })
        yield* change(2, { type: "something later" })
        yield* change(3, { type: "session_detached", sessionId: a, workstreamId: w })
        yield* change(4, { type: "session_detached", sessionId: b, workstreamId: w })
        yield* change(5, { type: "session_detached", sessionId: "not an id" })
        assert.deepStrictEqual(yield* runMigrations, [
          [2, "session_detachments"],
          [3, "checker_sessions"],
          [4, "events"]
        ])
        const rows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ id: Schema.String, at: Schema.Number, cursor: Schema.Number }),
          execute: () =>
            sql`SELECT session_id AS id, detached_at AS at, cursor FROM session_detachments ORDER BY session_id`
        })(undefined)
        assert.deepStrictEqual(rows, [
          { id: a, at: 30, cursor: 3 },
          { id: b, at: 40, cursor: 4 }
        ])
      })
    )

    it.effect("lets a subscriber follow a target once at a time, and keeps the ended ones", () =>
      Effect.gen(function* () {
        yield* runMigrations
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO changes (cursor, created_at, change_json) VALUES (1, 1, '{}')`
        const subscription = (id: string, endedAt: number | null) =>
          sql`
            INSERT INTO subscriptions
              (id, subscriber_key, target_key, ended_at, subscription_json, cursor)
            VALUES (${id}, 'session:s', 'decision:d', ${endedAt}, '{}', 1)
          `
        yield* subscription("ended", 5)
        yield* subscription("live", null)
        yield* subscription("ended again", 6)
        const error = yield* Effect.flip(subscription("second live", null))
        assert.strictEqual(error._tag, "SqlError")
        // Ended, it can be followed again.
        yield* sql`UPDATE subscriptions SET ended_at = 7 WHERE id = 'live'`
        yield* subscription("followed again", null)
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
