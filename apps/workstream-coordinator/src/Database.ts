import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, FileSystem, Layer, Path } from "effect"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { runMigrations } from "./migrations.ts"

/**
 * The solo Coordinator's own SQLite file (decision 0020), in the
 * configured data directory. A team Coordinator will swap this layer for
 * `@effect/sql-pg`; nothing else changes.
 */
const SqliteLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* CoordinatorConfig
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(config.dataDir, { recursive: true })
    return SqliteClient.layer({ filename: path.join(config.dataDir, "coordinator.sqlite") })
  })
)

/** The database, with every migration applied before anything uses it. */
export const DatabaseLive = Layer.effectDiscard(runMigrations).pipe(Layer.provideMerge(SqliteLive))
