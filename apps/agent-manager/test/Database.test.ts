import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { SqlClient } from "effect/sql"
import { AgentManagerConfig } from "../src/AgentManagerConfig.ts"
import { DatabaseLive } from "../src/Database.ts"

// A data directory that does not exist yet, inside a temporary directory
// removed when the test ends.
const TestConfig = Layer.effect(
  AgentManagerConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const tmp = yield* fs.makeTempDirectoryScoped()
    return AgentManagerConfig.of({ port: 0, dataDir: path.join(tmp, "data"), uiDir: tmp })
  })
)

const TestLive = DatabaseLive.pipe(
  Layer.provideMerge(TestConfig),
  Layer.provideMerge(NodeServices.layer)
)

describe("Agent Manager database", () => {
  it.effect("creates the data directory and applies the migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const config = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      assert.isTrue(yield* fs.exists(config.dataDir))

      const tables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
      `
      assert.includeMembers(
        tables.map((t) => t.name),
        ["effect_sql_migrations", "meta"]
      )

      yield* sql`INSERT INTO meta (key, value) VALUES ('hello', 'world')`
      const rows = yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = 'hello'`
      assert.deepStrictEqual(rows, [{ value: "world" }])
    }).pipe(Effect.provide(TestLive))
  )
})
