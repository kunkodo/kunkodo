import { PgClient, PgTypes } from "@effect/sql-pg"
import { type Layer, type Redacted, Result } from "effect"
import type { SqlClient, SqlError } from "effect/sql"

const { int8 } = PgTypes.OID

/**
 * Reads `int8`, which every cursor and timestamp is, as a number, as SQLite
 * and PGlite do and as the protocol has it; the driver reads a `bigint`. A
 * value a number cannot hold exactly fails the query that reads it. The
 * driver itself sends an integer past 32 bits as a `bigint`, so both are
 * written.
 */
const int8AsNumber: PgTypes.Codec<number | bigint> = {
  encode: (value) => PgTypes.encode(Number.isSafeInteger(value) ? BigInt(value) : value, int8),
  decode: (bytes) =>
    Result.flatMap(PgTypes.decode(bytes, int8, 1), (value) => {
      const number = Number(value)
      return Number.isSafeInteger(number)
        ? Result.succeed(number)
        : Result.fail(
            new PgTypes.CodecError({ message: `${String(value)} is not a safe integer (int8)` })
          )
    })
}

/** The Coordinator's own codecs: never the driver's registry for the whole process. */
const types = PgTypes.makeRegistry()
types.register(int8, int8AsNumber)

/** How the Coordinator connects to its database, besides its URL. */
export const postgresConfig = (url: Redacted.Redacted<string>) => ({
  url,
  types,
  applicationName: "kunkodo-coordinator",
  // A connection whose other end is gone without a word fails, not hangs.
  keepAlive: "10 seconds" as const
})

/** A pool of connections to the team Coordinator's database (team-coordinator 0002). */
export const layerPostgres = (
  url: Redacted.Redacted<string>
): Layer.Layer<SqlClient.SqlClient, SqlError.SqlError> => PgClient.layer(postgresConfig(url))
