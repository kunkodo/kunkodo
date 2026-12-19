import { ensurePrivateDirectory } from "@kunkodo/data-directory"
import { exclusiveSqlite } from "@kunkodo/local-server"
import { Effect, Layer, Path } from "effect"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { runMigrations } from "./migrations.ts"

/**
 * The solo Coordinator's own SQLite file (decision 0020), in the
 * configured data directory. A team Coordinator will swap this layer for
 * `@effect/sql-pg`; nothing else changes.
 */
const SqliteLive = Layer.unwrap(
  Effect.gen(function* () {
    const { dataDir } = yield* CoordinatorConfig
    const path = yield* Path.Path
    yield* ensurePrivateDirectory(dataDir)
    return exclusiveSqlite(path.join(dataDir, "coordinator.sqlite"), "Workstream Coordinator")
  })
)

/** The database, with every migration applied before anything uses it. */
export const DatabaseLive = Layer.effectDiscard(runMigrations).pipe(Layer.provideMerge(SqliteLive))
