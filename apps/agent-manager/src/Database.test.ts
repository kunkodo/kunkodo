import { NodeServices } from "@effect/platform-node"
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import { SessionId } from "@kunkodo/protocol"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { spawnSync } from "node:child_process"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { DatabaseLive } from "./Database.ts"
import { migrations } from "./migrations.ts"
import { TestConfig, tempDataDir } from "./test/TestStores.ts"

const TestLive = DatabaseLive.pipe(
  Layer.provideMerge(TestConfig),
  Layer.provideMerge(NodeServices.layer)
)

const databaseAt = (dataDir: string) =>
  DatabaseLive.pipe(
    Layer.provide(
      Layer.succeed(
        AgentManagerConfig,
        AgentManagerConfig.of({ port: 0, allowedOrigins: [], dataDir })
      )
    ),
    Layer.provide(NodeServices.layer)
  )

// The migrator's bookkeeping table: one row per applied migration.
const AppliedMigration = Schema.Struct({ migration_id: Schema.Int, name: Schema.String })

const appliedMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const applied = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AppliedMigration,
    execute: () => sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`
  })
  return yield* applied(undefined)
})

const tableNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const tables = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ name: Schema.String }),
    execute: () => sql`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`
  })
  return (yield* tables(undefined)).map((table) => table.name)
})

const everyMigration = [
  { migration_id: 1, name: "projects" },
  { migration_id: 2, name: "sessions" },
  { migration_id: 3, name: "session_updates" },
  { migration_id: 4, name: "permission_requests" },
  { migration_id: 5, name: "prompts" },
  { migration_id: 6, name: "session_list" },
  { migration_id: 7, name: "agent_defaults" },
  { migration_id: 8, name: "question_requests" },
  { migration_id: 9, name: "session_creation" },
  { migration_id: 10, name: "mcp_tokens" },
  { migration_id: 11, name: "checker" },
  { migration_id: 12, name: "coordinator_events" },
  { migration_id: 13, name: "coordinator_closures" },
  { migration_id: 14, name: "turn_evidence" },
  { migration_id: 15, name: "stale" },
  { migration_id: 16, name: "pointer_pending" },
  { migration_id: 17, name: "workflows" },
  { migration_id: 18, name: "coordinator_logs" }
]

const session = (n: number) => SessionId.make(`01a28d6d-51b4-7691-9683-4d6a4c07cf5${n}`)

describe("Agent Manager database", () => {
  it.effect("creates the data directory and applies every migration to an empty database", () =>
    Effect.gen(function* () {
      const config = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      assert.isTrue(yield* fs.exists(path.join(config.dataDir, "agent-manager.sqlite")))
      // For the engineer's own user alone: the transcripts are in there.
      assert.strictEqual((yield* fs.stat(config.dataDir)).mode & 0o777, 0o700)

      assert.deepStrictEqual(yield* appliedMigrations, everyMigration)
      assert.deepStrictEqual(yield* tableNames, [
        "agent_defaults",
        "checker_runs",
        "checker_settings",
        "checker_snapshots",
        "coordinator_closures",
        "coordinator_cursors",
        "coordinator_transcripts",
        "decision_boundaries",
        "decision_boundary_files",
        "decision_turns",
        "effect_sql_migrations",
        "evidence_pending",
        "mcp_tokens",
        "permission_requests",
        "pointer_baselines",
        "pointer_pending",
        "projects",
        "prompts",
        "question_requests",
        "session_creations",
        "session_updates",
        "sessions",
        "stale_touches",
        "store_identity",
        "workflow_decisions",
        "workflow_enablements",
        "workflow_outside_writes",
        "workflow_run_updates",
        "workflow_runs",
        "workflow_state_writes",
        "workflow_steps",
        "workflow_write_hosts",
        "workflow_write_targets"
      ])
    }).pipe(Effect.provide(TestLive))
  )

  it.effect("creates no database behind a link in place of the data directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dataDir = yield* tempDataDir
      // A directory of someone else's, which others may look into.
      const target = path.join(dataDir, "..", "someone-elses")
      yield* fs.makeDirectory(target, { recursive: true })
      yield* fs.chmod(target, 0o755)
      yield* fs.symlink(target, dataDir)

      const error = yield* Effect.void.pipe(Effect.provide(databaseAt(dataDir)), Effect.flip)
      assert.strictEqual(error._tag, "DataDirectoryNotOurs")
      assert.deepStrictEqual(yield* fs.readDirectory(target), [])
      assert.strictEqual((yield* fs.stat(target)).mode & 0o777, 0o755)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  // A database of epic 1, with its sessions, opened by this version.
  it.effect("gives the sessions of an older database their place in the list, and it an id", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(dataDir, { recursive: true })
      const filename = path.join(dataDir, "agent-manager.sqlite")
      const created = [
        ["newest", 30],
        ["same time, second", 20],
        ["oldest", 10],
        ["same time, first", 20]
      ] as const

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const older = Effect.map(migrations, (all) => all.filter(([id]) => id <= 5))
        assert.strictEqual((yield* SqliteMigrator.run({ loader: older })).length, 5)
        yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 1)`
        for (const [id, at] of created) {
          yield* sql`
            INSERT INTO sessions (id, project_id, agent, checkout, state, config, created_at, updated_at)
            VALUES (${id}, 'p', 'claude', '{}', 'idle', '{}', ${at}, ${at})
          `
        }
      }).pipe(Effect.provide(SqliteClient.layer({ filename })))

      const Listed = Schema.Struct({ id: Schema.String, revision: Schema.Int })
      const read = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const sessions = SqlSchema.findAll({
          Request: Schema.Void,
          Result: Listed,
          execute: () => sql`SELECT id, revision FROM sessions ORDER BY revision`
        })
        const identity = SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ id: Schema.String }),
          execute: () => sql`SELECT id FROM store_identity`
        })
        return { sessions: yield* sessions(undefined), identity: yield* identity(undefined) }
      })
      const first = yield* read.pipe(Effect.provide(databaseAt(dataDir)))
      assert.deepStrictEqual(first.sessions, [
        { id: "oldest", revision: 1 },
        { id: "same time, first", revision: 2 },
        { id: "same time, second", revision: 3 },
        { id: "newest", revision: 4 }
      ])
      assert.strictEqual(first.identity.length, 1)
      assert.match(first.identity[0]?.id ?? "", /^[0-9a-f]{32}$/)
      // Both stay as they are when it is opened again.
      assert.deepStrictEqual(yield* read.pipe(Effect.provide(databaseAt(dataDir))), first)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps what was handled of a log with no identity apart from any that has one", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(dataDir, { recursive: true })
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const older = Effect.map(migrations, (all) => all.filter(([id]) => id <= 17))
        yield* SqliteMigrator.run({ loader: older })
        yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 1)`
        // Open, closed and reported, and closed while the Coordinator was away.
        for (const [n, closedAt, reported] of [
          [1, null, 0],
          [2, 5, 1],
          [3, 5, 0]
        ] as const) {
          yield* sql`
            INSERT INTO sessions (id, project_id, agent, checkout, state, config, created_at,
                                  updated_at, closed_at, closure_reported, revision)
            VALUES (${session(n)}, 'p', 'claude', '{}', 'idle', '{}', 1, 1, ${closedAt}, ${reported}, ${n})
          `
        }
        yield* sql`UPDATE coordinator_events SET cursor = 7`
        yield* sql`INSERT INTO workflow_event_cursor (singleton, cursor) VALUES (1, 9)`
      }).pipe(
        Effect.provide(SqliteClient.layer({ filename: path.join(dataDir, "agent-manager.sqlite") }))
      )
      yield* Effect.gen(function* () {
        const store = yield* CoordinatorEventStore
        const unnamed = { id: "", headCursor: undefined }
        assert.strictEqual(yield* store.resume("sessions", unnamed), 7)
        assert.strictEqual(yield* store.resume("workflows", unnamed), 9)
        assert.deepStrictEqual(yield* store.pendingClosures(""), [session(3)])
        const named = { id: "log", headCursor: 100 }
        assert.strictEqual(yield* store.resume("sessions", named), 0)
        assert.strictEqual(yield* store.resume("workflows", named), 0)
        assert.deepStrictEqual(yield* store.pendingClosures("log"), [session(2), session(3)])
      }).pipe(Effect.provide(CoordinatorEventStore.layer.pipe(Layer.provide(databaseAt(dataDir)))))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("applies nothing when the migrator runs a second time", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* SqliteMigrator.run({ loader: migrations }), [])
      assert.deepStrictEqual(yield* appliedMigrations, everyMigration)
    }).pipe(Effect.provide(TestLive))
  )

  it.effect("applies nothing when an existing database is opened again", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const first = yield* appliedMigrations.pipe(Effect.provide(databaseAt(dataDir)))
      const second = yield* appliedMigrations.pipe(Effect.provide(databaseAt(dataDir)))
      assert.deepStrictEqual(first, everyMigration)
      assert.deepStrictEqual(second, everyMigration)
    }).pipe(Effect.provide(NodeServices.layer))
  )

  // The second one would otherwise end the agents of the first. The lock has to
  // keep out another process: that one is tested by the live check too.
  it.live(
    "is for one Agent Manager at a time, and free again once that has stopped",
    () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        const path = yield* Path.Path
        const file = path.join(dataDir, "agent-manager.sqlite")
        const elsewhere = Effect.sync(
          () =>
            spawnSync(
              process.execPath,
              [
                "-e",
                `new (require("node:sqlite").DatabaseSync)(process.argv[1]).exec("SELECT * FROM sessions")`,
                file
              ],
              { encoding: "utf8" }
            ).status
        )
        yield* Effect.gen(function* () {
          assert.notStrictEqual(yield* elsewhere, 0)
          const error = yield* appliedMigrations.pipe(
            // Opened once more, not the one that is open already.
            Effect.provide(databaseAt(dataDir), { local: true }),
            Effect.flip
          )
          assert.strictEqual(error._tag, "DataDirectoryInUse")
          assert.include(error.message, file)
          assert.include(error.message, "KUNKODO_DATA_DIR")
          // The first is none the worse for it.
          assert.deepStrictEqual(yield* appliedMigrations, everyMigration)
        }).pipe(Effect.provide(databaseAt(dataDir)))
        assert.strictEqual(yield* elsewhere, 0)
        assert.deepStrictEqual(
          yield* appliedMigrations.pipe(Effect.provide(databaseAt(dataDir))),
          everyMigration
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    20000
  )

  // The stores rely on both. Foreign keys back up their own existence
  // checks, and FULL makes a committed update durable before it is sent.
  it.effect("enforces foreign keys and syncs every commit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const foreignKeys = SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ foreign_keys: Schema.Int }),
        execute: () => sql`PRAGMA foreign_keys`
      })
      const synchronous = SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ synchronous: Schema.Int }),
        execute: () => sql`PRAGMA synchronous`
      })
      assert.deepStrictEqual(yield* foreignKeys(undefined), { foreign_keys: 1 })
      assert.deepStrictEqual(yield* synchronous(undefined), { synchronous: 2 })
    }).pipe(Effect.provide(TestLive))
  )
})
