import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Schema } from "effect"
import { SqlClient, type SqlError } from "effect/sql"

/** Another process holds the database lock. */
export class DataDirectoryInUse extends Schema.TaggedError<
  DataDirectoryInUse,
  { readonly brand: unique symbol }
>()("DataDirectoryInUse", { message: Schema.String }) {}

/**
 * Takes the database for this process alone, for as long as it is open. The
 * operating system lets go of the lock when the process dies, however it dies.
 */
const Exclusive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`PRAGMA locking_mode = EXCLUSIVE`
    // SQLite takes the lock with the first write, and then keeps it.
    yield* sql.withTransaction(Effect.void)
  })
)

/** Opens SQLite and acquires its exclusive lock before exposing the client. */
export const exclusiveSqlite = (filename: string, serviceName: string) =>
  Exclusive.pipe(
    Layer.provideMerge(SqliteClient.layer({ filename })),
    Layer.catchTag("SqlError", (error) => {
      const failure: Effect.Effect<
        Layer.Layer<SqliteClient.SqliteClient | SqlClient.SqlClient>,
        SqlError.SqlError | DataDirectoryInUse
      > = Effect.fail(
        error.reason._tag === "LockTimeoutError"
          ? new DataDirectoryInUse({
              message: `Another program is using ${filename}, most likely a running ${serviceName}. Use that one, or stop it and start again. To run a second one, give it a data directory of its own with KUNKODO_DATA_DIR.`
            })
          : error
      )
      return Layer.unwrap(failure)
    })
  )
