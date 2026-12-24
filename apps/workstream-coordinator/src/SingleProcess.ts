import { PgClient } from "@effect/sql-pg"
import { Context, Effect, Layer, Queue, type Redacted, Schema } from "effect"
import { SqlSchema } from "effect/sql"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { postgresConfig } from "./Postgres.ts"

/**
 * The advisory lock's key, "kunkod" in ASCII. Postgres keeps advisory locks
 * apart by database, so every Coordinator takes the same one in its own.
 */
const lockKey = 0x6b756e6b6f64

/** Listened to only to learn that the connection ended: nothing is sent on it. */
const channel = "kunkodo_coordinator"

/** The connection that held the lock ended, so another process may hold it now. */
export class DatabaseLockLost extends Schema.TaggedError<
  DatabaseLockLost,
  { readonly brand: unique symbol }
>()("DatabaseLockLost", { message: Schema.String }) {}

const Taken = Schema.Struct({ taken: Schema.Boolean })

/**
 * Takes the lock on a session of its own, kept for as long as the scope is
 * open, and waits while another process holds it. Postgres lets go of it when
 * the session ends, however it ends.
 */
const takeLock = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  // Whatever the server or the URL sets, neither a long wait nor the long
  // quiet after it ends the session. Postgres also asks after a client that
  // went without a word, so that its lock does not outlive it by hours.
  yield* sql`SET statement_timeout = 0`
  yield* sql`SET lock_timeout = 0`
  yield* sql`SET idle_session_timeout = 0`
  yield* sql`SET tcp_keepalives_idle = 10`
  yield* sql`SET tcp_keepalives_interval = 5`
  yield* sql`SET tcp_keepalives_count = 3`
  const tryLock = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Taken,
    execute: () => sql`SELECT pg_try_advisory_lock(${lockKey}) AS taken`
  })
  // A SELECT with no FROM always has a row.
  const { taken } = yield* tryLock(undefined).pipe(
    Effect.catchTags({ NoSuchElementError: Effect.die, SchemaError: Effect.die })
  )
  if (!taken) {
    yield* Effect.logInfo(
      "Another Workstream Coordinator is running on this database. Waiting for it to stop."
    )
    yield* sql`SELECT pg_advisory_lock(${lockKey})`
    yield* Effect.logInfo("The other Workstream Coordinator stopped. Starting.")
  }
  return yield* sql.listen(channel)
})

/**
 * That this process alone does its Coordinator's work (team-coordinator 0002).
 * Only one process may:
 *
 * - run the migrations and initialise membership or write the bootstrap code;
 * - poll the forges and keep what it learned of their limits
 *   (`Integrations`, `ForgeHttp`), and hold their tokens and the Jira sites
 *   (`ForgeTokens`, `JiraSites`), which are in its data directory and memory;
 * - wake the change feed, whose subscribers it holds in memory (`ChangeFeed`);
 * - check proofs, since the nonces of the challenges are in memory
 *   (`ClientAccess` in `@kunkodo/local-server`);
 * - close sockets when a machine is revoked (`MachineConnections`).
 *
 * Each says so where it is done. To run several on one database, each has to
 * move out of the process first (team-coordinator's backlog).
 *
 * On Postgres, a session-level advisory lock is held on the database for as
 * long as the process runs, and a second process waits for it here, before it
 * takes the port. On SQLite, opening the file takes its lock, and a second
 * process fails (`Database.ts`).
 */
export class SingleProcess extends Context.Service<
  SingleProcess,
  {
    /**
     * Fails once the lock is gone while the process runs, as when Postgres
     * restarts. Another process may have it by then: this one has to stop.
     */
    readonly lost: Effect.Effect<never, DatabaseLockLost>
  }
>()("kunkodo/workstream-coordinator/SingleProcess") {
  /** Holds the lock of the Postgres database at `url`. */
  static readonly layerPostgres = (url: Redacted.Redacted<string>) =>
    Layer.effect(
      SingleProcess,
      Effect.gen(function* () {
        const notifications = yield* takeLock
        return SingleProcess.of({
          lost: Effect.forever(Queue.take(notifications)).pipe(
            Effect.catchTag("SqlError", (error) =>
              Effect.logError("The connection that holds the database's lock ended", error).pipe(
                Effect.andThen(
                  Effect.fail(
                    new DatabaseLockLost({
                      message:
                        "The Workstream Coordinator lost its lock on the database, so another one may be running on it. This one stops: start it again."
                    })
                  )
                )
              )
            )
          )
        })
      })
    ).pipe(Layer.provide(PgClient.layerFrom(PgClient.makeClient(postgresConfig(url)))))

  static readonly layer = Layer.unwrap(
    Effect.map(CoordinatorConfig, ({ databaseUrl }) =>
      databaseUrl === undefined
        ? Layer.succeed(SingleProcess, SingleProcess.of({ lost: Effect.never }))
        : SingleProcess.layerPostgres(databaseUrl)
    )
  )
}
