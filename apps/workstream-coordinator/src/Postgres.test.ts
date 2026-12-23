import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { layerPostgres } from "./Postgres.ts"
import { makePostgresDatabase, testPostgresUrl } from "./test/Dialects.ts"

// PGlite reads `int8` as a number by itself: only the driver of a real
// Postgres reads a `bigint`.
describe.skipIf(testPostgresUrl === undefined)("the Postgres client", () => {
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
        // Only that query failed.
        assert.deepStrictEqual(yield* sql`SELECT 1 AS one`, [{ one: 1 }])
      }).pipe(Effect.provide(layerPostgres(url)))
    })
  )
})
