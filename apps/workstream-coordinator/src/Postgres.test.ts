import { assert, describe, it } from "@effect/vitest"
import { Effect, Redacted, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { inspect } from "node:util"
import { layerPostgres } from "./Postgres.ts"
import {
  hasTestPostgres,
  makePostgresDatabase,
  makePostgresDatabaseOn,
  testPostgres
} from "./test/Dialects.ts"

/** The database that `url` connects to, as Postgres says. */
const databaseAt = (url: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    return yield* SqlSchema.findOne({
      Request: Schema.Void,
      Result: Schema.Struct({ name: Schema.String }),
      execute: () => sql`SELECT current_database() AS name`
    })(undefined)
  }).pipe(Effect.provide(layerPostgres(url)))

// PGlite reads `int8` as a number by itself: only the driver of a real
// Postgres reads a `bigint`.
describe.skipIf(!hasTestPostgres)("the Postgres client", () => {
  it.effect("reads and writes int8 as a number, and refuses one it cannot hold", () =>
    Effect.gen(function* () {
      const url = yield* makePostgresDatabase
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`CREATE TABLE numbers (value BIGINT)`
        const values = [
          0,
          -1,
          2 ** 31,
          1_700_000_000_000,
          Number.MAX_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER
        ]
        for (const value of values) yield* sql`INSERT INTO numbers (value) VALUES (${value})`
        yield* sql`INSERT INTO numbers (value) VALUES (NULL)`
        const read = SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ value: Schema.NullOr(Schema.Int) }),
          execute: () => sql`SELECT value FROM numbers`
        })
        assert.deepStrictEqual(
          (yield* read(undefined)).map(({ value }) => value),
          [...values, null]
        )
        // What Postgres makes an int8 of its own, and an array of them.
        const [made] = yield* sql`
          SELECT COUNT(*) AS count, ARRAY[1, 2]::BIGINT[] AS list FROM numbers
        `
        assert.deepStrictEqual(made, { count: 7, list: [1, 2] })

        for (const beyond of ["9007199254740992", "-9007199254740992", "9223372036854775807"]) {
          const error = yield* Effect.flip(sql`SELECT CAST(${beyond} AS BIGINT) AS value`)
          assert.include(String(error.reason.cause), `${beyond} is not a safe integer`)
        }
        // Nor is one written, alone or in a list, that could not be read back.
        const [least, most] = [
          BigInt(Number.MIN_SAFE_INTEGER),
          BigInt(Number.MAX_SAFE_INTEGER)
        ] as const
        const one = BigInt(1)
        assert.deepStrictEqual(
          yield* sql`
            SELECT CAST(${least} AS BIGINT) AS least, CAST(${most} AS BIGINT) AS most,
                   CAST(${[least, most]} AS BIGINT[]) AS list
          `,
          [
            {
              least: Number.MIN_SAFE_INTEGER,
              most: Number.MAX_SAFE_INTEGER,
              list: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]
            }
          ]
        )
        for (const beyond of [least - one, most + one]) {
          for (const statement of [
            sql`SELECT CAST(${beyond} AS BIGINT) IS NULL AS none`,
            sql`SELECT CAST(${[most, beyond]} AS BIGINT[]) IS NULL AS none`
          ]) {
            const error = yield* Effect.flip(statement)
            assert.include(String(error.reason.cause), `${beyond} is not a safe integer`)
          }
        }
        // Only that query failed.
        assert.deepStrictEqual(yield* sql`SELECT 1 AS one`, [{ one: 1 }])
      }).pipe(Effect.provide(layerPostgres(url)))
    })
  )

  it.effect("tests on a database of its own, or on none", () =>
    Effect.gen(function* () {
      const server = Redacted.value(yield* testPostgres)
      const url = yield* makePostgresDatabaseOn(server)
      assert.match((yield* databaseAt(url)).name, /^kunkodo_test_/)
      assert.strictEqual(`/${(yield* databaseAt(url)).name}`, new URL(Redacted.value(url)).pathname)

      // The driver would take `dbname` over the path, and every test the server's own.
      const canary = "s3cret"
      const named = new URL(server)
      named.password = canary
      named.searchParams.set("dbname", "postgres")
      for (const refused of [named.href, `postgres://postgres:${canary}@127.0.0.1:port/postgres`]) {
        const error = yield* Effect.flip(makePostgresDatabaseOn(refused))
        const shown = `${String(error)} ${inspect(error, { depth: 20 })} ${JSON.stringify(error)}`
        assert.include(shown, "Expected a URL such as postgres://")
        assert.notInclude(shown, canary)
      }
    })
  )
})
