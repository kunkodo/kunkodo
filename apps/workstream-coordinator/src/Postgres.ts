import { PgClient, PgTypes } from "@effect/sql-pg"
import { type Layer, type Redacted, Result, Schema } from "effect"
import type { SqlClient, SqlError } from "effect/sql"

const { int8 } = PgTypes.OID

/** The parameters a URL may have, and the values the driver takes without quoting them. */
const parameters: ReadonlyMap<string, RegExp> = new Map([
  ["sslmode", /^(disable|allow|prefer|require|verify-ca|verify-full)$/],
  ["connect_timeout", /^\d{1,6}$/],
  ["application_name", /^/],
  ["options", /^/]
])

const decoded = (component: string) => {
  try {
    return decodeURIComponent(component)
  } catch {
    return undefined
  }
}

const isPostgresUrl = (text: string) => {
  const url = URL.parse(text)
  if (url === null || !/^postgres(ql)?:$/.test(url.protocol) || url.hash !== "") return false
  const host = /^\[.*\]$/.test(url.hostname) ? "ipv6" : decoded(url.hostname)
  return (
    host !== undefined &&
    /^[^:@]+$/.test(host) &&
    /^[^:]*$/.test(decoded(url.username) ?? ":") &&
    decoded(url.password) !== undefined &&
    /^\/[\w.-]+$/.test(url.pathname) &&
    [...url.searchParams].every(([name, value]) => parameters.get(name)?.test(value) ?? false)
  )
}

/**
 * The URL of a Postgres database, as the Coordinator takes it: a host, a
 * database's name, credentials only before the `@`. The driver takes more,
 * and lets a parameter override the rest. But a part of a URL written wrong
 * lands in another, and what the driver, the resolver or Postgres then says
 * of a host, a user or a database not found quotes it, password and all. So
 * nothing that may hold a misplaced password is passed on, and a refusal
 * never says what was given. A Unix socket's folder is a host with its
 * slashes encoded (`%2Fvar%2Frun%2Fpostgresql`).
 */
export const PostgresUrl = Schema.RedactedFromValue(
  Schema.String.check(
    Schema.makeFilter(isPostgresUrl, {
      message:
        "Expected a URL such as postgres://user:password@host:5432/database, with any special character of the password percent-encoded, and no parameters but sslmode, connect_timeout, application_name and options"
    })
  )
)

/** A number that both `int8` and JavaScript hold exactly, or a failure of the query. */
const safely = <A>(
  value: unknown,
  use: (number: number) => Result.Result<A, PgTypes.CodecError>
) => {
  const number = Number(value)
  return Number.isSafeInteger(number)
    ? use(number)
    : Result.fail(
        new PgTypes.CodecError({ message: `${String(value)} is not a safe integer (int8)` })
      )
}

/**
 * Reads `int8`, which every cursor and timestamp is, as a number, as SQLite
 * and PGlite do and as the protocol has it; the driver reads a `bigint`. A
 * value a number cannot hold exactly fails the query that reads or writes it.
 * The driver itself sends an integer past 32 bits as a `bigint`, so both are
 * written.
 */
const int8AsNumber: PgTypes.Codec<number | bigint> = {
  encode: (value) => safely(value, (number) => PgTypes.encode(BigInt(number), int8)),
  decode: (bytes) =>
    Result.flatMap(PgTypes.decode(bytes, int8, 1), (value) => safely(value, Result.succeed))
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
