import { PgClient } from "@effect/sql-pg"
import { PgliteClient } from "@effect/sql-pglite"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Clock, Effect, Layer, Redacted, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import type { SqlClient } from "effect/sql"
import { layerPostgres, PostgresUrl } from "../Postgres.ts"

const testSetting = process.env["KUNKODO_TEST_POSTGRES_URL"]

/**
 * Whether there is a real Postgres to test on, as in CI. Its user must be able
 * to create databases. Read here, where a test file decides which tests it has.
 */
export const hasTestPostgres = testSetting !== undefined

/**
 * Its URL, once checked as the Coordinator's own setting is. No test reads the
 * variable itself: what Node says of a malformed URL quotes it, password and
 * all, and a failed test prints that.
 */
export const testPostgres = Effect.suspend(() =>
  testSetting === undefined
    ? Effect.die(new Error("No Postgres to test on"))
    : Schema.decodeEffect(PostgresUrl)(testSetting)
)

/**
 * A database of the test's own on the server at `server`, dropped when the
 * scope closes, whoever is still connected to it.
 */
export const makePostgresDatabaseOn = Effect.fn("makePostgresDatabaseOn")(function* (
  server: string
) {
  // Refused as the setting is: `dbname` would override the path, and put every
  // test in one database.
  const admin = yield* Schema.decodeEffect(PostgresUrl)(server)
  const random = yield* SecureRandom.SecureRandom
  const name = `kunkodo_test_${(yield* random.uuidV7()).replaceAll("-", "")}`
  const asAdmin = (statement: string) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      yield* sql.unsafe(statement)
    }).pipe(Effect.provide(PgClient.layerFrom(PgClient.makeClient({ url: admin }))), Effect.scoped)
  yield* Effect.acquireRelease(asAdmin(`CREATE DATABASE ${name}`), () =>
    Effect.orDie(asAdmin(`DROP DATABASE ${name} WITH (FORCE)`))
  )
  const url = new URL(server)
  url.pathname = `/${name}`
  return Redacted.make(url.href)
}, Effect.provide(SecureRandom.layerWebCrypto))

/** `makePostgresDatabaseOn` the server to test on. */
export const makePostgresDatabase = Effect.flatMap(testPostgres, (server) =>
  makePostgresDatabaseOn(Redacted.value(server))
)

// The pool looks for idle connections every minute of its clock. It gets the
// real one: a test that moves its own by years would wait for every look.
const layerTestPostgres = Layer.unwrap(Effect.map(makePostgresDatabase, layerPostgres)).pipe(
  Layer.provide(Layer.succeed(Clock.Clock, Clock.Clock.defaultValue()))
)

/**
 * The Coordinator's two dialects: SQLite, and Postgres through PGlite, both
 * in memory, so that no Postgres server is needed (decision 0020); and, where
 * `KUNKODO_TEST_POSTGRES_URL` names one, Postgres itself through the
 * Coordinator's own client (team-coordinator 0002), whose driver and
 * connections PGlite does not have. Build one per test.
 */
export const dialects: ReadonlyArray<readonly [string, Layer.Layer<SqlClient.SqlClient, unknown>]> =
  [
    ["SQLite", SqliteClient.layer({ filename: ":memory:" })],
    ["Postgres (PGlite)", PgliteClient.layer()],
    ...(hasTestPostgres ? [["Postgres", layerTestPostgres] as const] : [])
  ]
