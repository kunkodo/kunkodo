import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { DatabaseLive } from "./Database.ts"

// A data directory that does not exist yet, inside a temporary directory
// removed when the test ends.
const TestConfig = Layer.effect(
  AgentManagerConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const tmp = yield* fs.makeTempDirectoryScoped()
    return AgentManagerConfig.of({ port: 0, dataDir: path.join(tmp, "data") })
  })
)

const TestLive = DatabaseLive.pipe(
  Layer.provideMerge(TestConfig),
  Layer.provideMerge(NodeServices.layer)
)

// The migrator's bookkeeping table: one row per applied migration.
const AppliedMigration = Schema.Struct({ migration_id: Schema.Int, name: Schema.String })

describe("Agent Manager database", () => {
  it.effect("creates the data directory and runs the migrator", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const config = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      assert.isTrue(yield* fs.exists(path.join(config.dataDir, "agent-manager.sqlite")))

      // The table exists (the query would fail otherwise) and holds no
      // rows, because there are no migrations yet.
      const applied = SqlSchema.findAll({
        Request: Schema.Void,
        Result: AppliedMigration,
        execute: () => sql`SELECT migration_id, name FROM effect_sql_migrations`
      })
      assert.deepStrictEqual(yield* applied(undefined), [])
    }).pipe(Effect.provide(TestLive))
  )
})
