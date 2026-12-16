import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { migrations } from "./migrations.ts"

/** Another Agent Manager runs on this data directory. */
export class DataDirectoryInUse extends Schema.TaggedError<
  DataDirectoryInUse,
  { readonly brand: unique symbol }
>()("DataDirectoryInUse", { message: Schema.String }) {}

/**
 * Takes the database for this process alone, for as long as it is open. The
 * operating system lets go of the lock when the process dies, however it dies.
 *
 * Startup takes what it finds unfinished for the remains of a dead Agent
 * Manager, and ends those agents. A second one on the same data would end the
 * agents of the first.
 */
const Exclusive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`PRAGMA locking_mode = EXCLUSIVE`
    // SQLite takes the lock with the first write, and then keeps it.
    yield* sql.withTransaction(Effect.void)
  })
)

/**
 * The Agent Manager's own SQLite database (decision 0020), opened in the
 * configured data directory, which is created if missing.
 */
const SqliteLive = Layer.unwrap(
  Effect.gen(function* () {
    const { dataDir } = yield* AgentManagerConfig
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(dataDir, { recursive: true })
    const filename = path.join(dataDir, "agent-manager.sqlite")
    return Exclusive.pipe(
      Layer.provideMerge(SqliteClient.layer({ filename })),
      Layer.catchTag("SqlError", (error) => {
        const failure: Effect.Effect<
          Layer.Layer<SqliteClient.SqliteClient | SqlClient.SqlClient>,
          SqlError.SqlError | DataDirectoryInUse
        > = Effect.fail(
          error.reason._tag === "LockTimeoutError"
            ? new DataDirectoryInUse({
                message: `Another program is using ${filename}, most likely an Agent Manager that is already running. Use that one, or stop it and start again. To run a second one, give it a data directory of its own with KUNKODO_DATA_DIR.`
              })
            : error
        )
        return Layer.unwrap(failure)
      })
    )
  })
)

/** The database, with every migration applied before anything uses it. */
export const DatabaseLive = SqliteMigrator.layer({ loader: migrations }).pipe(
  Layer.provideMerge(SqliteLive)
)
