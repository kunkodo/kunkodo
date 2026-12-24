import { TranscriptSignals } from "./TranscriptSignals.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"
import { SqliteMigrator } from "@effect/sql-sqlite-node"
import { ensurePrivateDirectory } from "@kunkodo/data-directory"
import { exclusiveSqlite } from "@kunkodo/local-server"
import { Effect, Layer, Path } from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { migrations } from "./migrations.ts"

/** The Agent Manager's private SQLite database, locked before recovery. */
const SqliteLive = Layer.unwrap(
  Effect.gen(function* () {
    const { dataDir } = yield* AgentManagerConfig
    const path = yield* Path.Path
    yield* ensurePrivateDirectory(dataDir)
    return exclusiveSqlite(path.join(dataDir, "agent-manager.sqlite"), "Agent Manager")
  })
)

/** The database, with every migration applied before anything uses it. */
export const DatabaseLive = SqliteMigrator.layer({ loader: migrations }).pipe(
  Layer.provideMerge(SqliteLive),
  Layer.merge(WorkflowSignals.layer),
  Layer.merge(TranscriptSignals.layer)
)
