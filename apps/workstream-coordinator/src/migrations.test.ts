import { assert, layer } from "@effect/vitest"
import { Change, Entry, EntryId, SessionId, WorkstreamId } from "@kunkodo/protocol"
import { Effect, Layer, Schema } from "effect"
import { Migrator, SqlClient, SqlSchema } from "effect/sql"
import { ChangeLog } from "./ChangeLog.ts"
import { migrationSteps, runMigrations } from "./migrations.ts"
import { StoresLive } from "./Stores.ts"
import { dialects } from "./test/Dialects.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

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

    it.effect("has each agent session follow its decisions from before subscriptions", () =>
      Effect.gen(function* () {
        const upTo3 = Migrator.make({})({
          loader: Migrator.fromRecord({
            "0001_workstreams": migrationSteps["0001_workstreams"],
            "0002_session_detachments": migrationSteps["0002_session_detachments"],
            "0003_checker_sessions": migrationSteps["0003_checker_sessions"]
          })
        })
        yield* upTo3
        const sql = yield* SqlClient.SqlClient
        const workstreamId = WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805")
        const sessionId = SessionId.make("01a28d6d-51b4-7691-9683-4d6a4c07cf35")
        const workstream = {
          id: workstreamId,
          title: "Before",
          brief: "",
          stage: "active",
          links: [],
          createdAt: 1,
          updatedAt: 1
        } as const
        const decision = (
          id: string,
          author: Entry["author"],
          session?: Entry["session"]
        ): Entry => ({
          id: EntryId.make(id),
          workstreamId,
          author,
          ...(session === undefined ? {} : { session }),
          createdAt: 2,
          body: {
            type: "decision",
            choice: "Keep it.",
            optionsRejected: "",
            rationale: "It works.",
            authority: "own-call",
            needsReview: false,
            supersedes: [],
            links: []
          }
        })
        const byAgent = decision(
          "01a28c92-e3d4-75c9-ad5b-5d05d75f3806",
          { type: "agent", name: "Codex" },
          { id: sessionId, turn: 1 }
        )
        const byPerson = decision("01a28c92-e3d4-75c9-ad5b-5d05d75f3807", {
          type: "person",
          name: "Ada"
        })
        const encodeChange = Schema.encodeEffect(Schema.fromJsonString(Change))
        const encodeEntry = Schema.encodeEffect(Schema.fromJsonString(Entry))
        yield* sql`
          INSERT INTO changes (cursor, created_at, change_json)
          VALUES (1, 1, ${yield* encodeChange({ type: "workstream", workstream })})
        `
        yield* sql`
          INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
          VALUES (${workstreamId}, 'Before', '', 'active', '[]', 1, 1)
        `
        yield* sql`
          INSERT INTO changes (cursor, created_at, change_json) VALUES (2, 1, ${yield* encodeChange(
            {
              type: "session_attached",
              attachment: { sessionId, workstreamId, attachedAt: 1 }
            }
          )})
        `
        yield* sql`
          INSERT INTO session_attachments (session_id, workstream_id, attached_at, cursor)
          VALUES (${sessionId}, ${workstreamId}, 1, 2)
        `
        for (const [cursor, entry] of [
          [3, byAgent],
          [4, byPerson]
        ] as const) {
          yield* sql`
            INSERT INTO changes (cursor, created_at, change_json)
            VALUES (${cursor}, 2, ${yield* encodeChange({ type: "entry", entry })})
          `
          yield* sql`
            INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
            VALUES (${entry.id}, ${workstreamId}, 'decision', ${cursor}, ${yield* encodeEntry(entry)})
          `
        }
        yield* runMigrations

        const stores = yield* Layer.build(StoresLive)
        yield* Effect.gen(function* () {
          const log = yield* ChangeLog
          const page = yield* log.readPage({ afterCursor: 4, limit: 10 })
          assert.deepStrictEqual(
            page.changes.map(({ change }) => change.type),
            ["subscription"]
          )
          const [backfilled] = page.changes
          const subscription =
            backfilled?.change.type === "subscription" ? backfilled.change.subscription : undefined
          assert.deepStrictEqual(subscription, {
            id: subscription!.id,
            subscriber: { type: "session", sessionId },
            target: { type: "decision", workstreamId, decisionId: byAgent.id },
            createdBy: { type: "agent", name: "Codex" },
            createdAt: 2
          })
          const store = yield* WorkstreamStore
          const disputed = yield* store.writeEntry(
            { scope: { client: true }, key: "dispute" },
            {
              workstreamId,
              author: { type: "person", name: "Ada" },
              body: { type: "review", verdict: "dispute", targets: [byAgent.id], text: "" },
              tellAgent: true
            }
          )
          const after = yield* log.read({ afterCursor: 5, limit: 10 })
          assert.deepStrictEqual(
            after.map(({ change }) => change.type),
            ["entry", "event"]
          )
          assert.strictEqual(disputed.cursor, 7)
        }).pipe(Effect.provideContext(stores))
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
