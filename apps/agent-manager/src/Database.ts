import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node"
import { Effect, FileSystem, Layer, Path } from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { migrations } from "./migrations.ts"

/**
 * The Agent Manager's own SQLite database (decision 0020), opened in the
 * configured data directory, which is created if missing.
 */
const SqliteLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* AgentManagerConfig
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(config.dataDir, { recursive: true })
    return SqliteClient.layer({ filename: path.join(config.dataDir, "agent-manager.sqlite") })
  })
)

/** The database, with every migration applied before anything uses it. */
export const DatabaseLive = SqliteMigrator.layer({ loader: migrations }).pipe(
  Layer.provideMerge(SqliteLive)
)
