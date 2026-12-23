import { ensurePrivateDirectory } from "@kunkodo/data-directory"
import { exclusiveSqlite } from "@kunkodo/local-server"
import { Effect, Layer, Path } from "effect"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { runMigrations } from "./migrations.ts"
import { layerPostgres } from "./Postgres.ts"
import { SingleProcess } from "./SingleProcess.ts"

/**
 * The Coordinator's database (team-coordinator 0002): the Postgres one it is
 * given, for a team, or else its own SQLite file in the configured data
 * directory, which opening it locks. Both have the one set of migrations.
 */
const ClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const { databaseUrl, dataDir } = yield* CoordinatorConfig
    // Opened only once this process alone may, on Postgres as on SQLite.
    yield* SingleProcess
    if (databaseUrl !== undefined) {
      yield* Effect.logInfo("Keeping the record in the Postgres database it was given")
      return layerPostgres(databaseUrl)
    }
    const path = yield* Path.Path
    yield* ensurePrivateDirectory(dataDir)
    return exclusiveSqlite(path.join(dataDir, "coordinator.sqlite"), "Workstream Coordinator")
  })
)

/** The database, with every migration applied before anything uses it. */
export const DatabaseLive = Layer.effectDiscard(runMigrations).pipe(Layer.provideMerge(ClientLive))
