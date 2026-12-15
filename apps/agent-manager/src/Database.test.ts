import { NodeServices } from "@effect/platform-node"
import { SqliteMigrator } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { spawnSync } from "node:child_process"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { migrations } from "./migrations.ts"
import { TestConfig, tempDataDir } from "./TestStores.ts"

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
  { migration_id: 5, name: "prompts" }
]

describe("Agent Manager database", () => {
  it.effect("creates the data directory and applies every migration to an empty database", () =>
    Effect.gen(function* () {
      const config = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      assert.isTrue(yield* fs.exists(path.join(config.dataDir, "agent-manager.sqlite")))

      assert.deepStrictEqual(yield* appliedMigrations, everyMigration)
      assert.deepStrictEqual(yield* tableNames, [
        "effect_sql_migrations",
        "permission_requests",
        "projects",
        "prompts",
        "session_updates",
        "sessions"
      ])
    }).pipe(Effect.provide(TestLive))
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
  // checks, and FULL makes a committed update durable before it is published.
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
