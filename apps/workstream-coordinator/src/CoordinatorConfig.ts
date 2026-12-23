import { dataDirectory } from "@kunkodo/data-directory"
import { AllowedOrigin, listenAddress } from "@kunkodo/local-server"
import { AgentName, ForgeLoopbackOrigins } from "@kunkodo/protocol"
import { Config, Context, Duration, Effect, Layer, type Redacted, Schema } from "effect"
import { userInfo } from "node:os"
import { PostgresUrl } from "./Postgres.ts"

// The name that the engineer's entries are written under when none is set.
const osUserName = Effect.try(() => userInfo().username).pipe(
  Effect.map((name) => (name === "" ? "engineer" : name)),
  // Some systems have no user record for the process: the name only labels
  // the engineer's own entries, so a placeholder will do.
  Effect.orElseSucceed(() => "engineer")
)

const Authority = Schema.String.check(
  Schema.makeFilter((text) => {
    if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?$/.test(text)) {
      return "Expected an authority such as team.example:8443"
    }
    // Use the exact spelling in a browser's Host header, including IPv6.
    const url = URL.parse(`https://${text}`)
    return (
      (url?.host === text && !/^localhost\.?$/.test(url.hostname) && url.port !== "0") ||
      "Expected a canonical public host[:port]"
    )
  })
)

/** How long the poller waits between rounds at a host, unless told otherwise. */
export const defaultForgePollInterval = Duration.seconds(60)
const minForgePollInterval = Duration.seconds(10)

/**
 * The Coordinator's settings, read from the environment:
 *
 * - `KUNKODO_COORDINATOR_PORT`: HTTP port (default 7430).
 * - `KUNKODO_COORDINATOR_LISTEN_HOST`: bind address (default 127.0.0.1).
 * - `KUNKODO_COORDINATOR_PUBLIC_ADDRESSES`: additional allowed Host authorities,
 *   separated by commas. Empty by default.
 * - `KUNKODO_COORDINATOR_ALLOWED_ORIGINS`: additional web origins,
 *   separated by commas. Empty by default.
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file lives in its
 *   `workstream-coordinator` folder. Defaults to the OS app-data location
 *   (decision 0031, see `@kunkodo/data-directory`).
 * - `KUNKODO_COORDINATOR_DATABASE_URL`: the Postgres database that a team's
 *   Coordinator keeps its record in, such as
 *   `postgres://user:password@host:5432/database` (team-coordinator 0002,
 *   `PostgresUrl`). One
 *   of its own, connected to directly or through a pooler that keeps
 *   sessions. Unset, the record is in the SQLite file.
 * - `KUNKODO_ENGINEER_NAME`: the name of the person who uses the desktop app,
 *   written as the author of what they write and review
 *   (workstream-coordinator-core 0014). Defaults to the OS user name.
 * - `KUNKODO_FORGE_POLL_INTERVAL`: how long the Coordinator waits between
 *   rounds of polling a forge's followed items, such as `60 seconds`
 *   (events-integrations 0010). At least 10 seconds; 60 by default.
 * - `KUNKODO_FORGE_LOOPBACK_ORIGINS`: JSON mapping a forge host to a literal
 *   loopback HTTP origin. Empty by default (events-integrations 0016). A Jira
 *   site's host maps its `/_edge/tenant_info`, and `api.atlassian.com` the
 *   gateway its API is read through (evidence-pointers-jira 0013).
 */
export class CoordinatorConfig extends Context.Service<
  CoordinatorConfig,
  {
    readonly port: number
    readonly listenHost: string
    readonly publicAddresses: ReadonlyArray<string>
    readonly allowedOrigins: ReadonlyArray<string>
    readonly dataDir: string
    /** The team's Postgres database, or none for the SQLite file. */
    readonly databaseUrl: Redacted.Redacted<string> | undefined
    // Held to an agent's name's limits, so that no author name makes a change
    // larger than the log takes.
    readonly engineerName: typeof AgentName.Type
    readonly forgePollInterval: Duration.Duration
    readonly forgeLoopbackOrigins: Readonly<Record<string, string>>
  }
>()("kunkodo/workstream-coordinator/CoordinatorConfig") {
  static readonly layer = Layer.effect(
    CoordinatorConfig,
    Effect.gen(function* () {
      const port = yield* Config.Port("KUNKODO_COORDINATOR_PORT").pipe(Config.withDefault(7430))
      const listenHost = yield* Config.NonEmptyString("KUNKODO_COORDINATOR_LISTEN_HOST").pipe(
        Config.withDefault(listenAddress)
      )
      const publicAddresses = yield* Config.Array(
        Authority,
        "KUNKODO_COORDINATOR_PUBLIC_ADDRESSES"
      ).pipe(Config.withDefault([]))
      const allowedOrigins = yield* Config.Array(
        AllowedOrigin,
        "KUNKODO_COORDINATOR_ALLOWED_ORIGINS"
      ).pipe(Config.withDefault([]))
      const dataDir = yield* dataDirectory("workstream-coordinator")
      const databaseUrl = yield* Config.schema(
        PostgresUrl,
        "KUNKODO_COORDINATOR_DATABASE_URL"
      ).pipe(Config.withDefault(undefined))
      const engineerName = yield* Config.schema(AgentName, "KUNKODO_ENGINEER_NAME").pipe(
        Config.withDefault(yield* osUserName)
      )
      const forgePollInterval = yield* Config.Duration("KUNKODO_FORGE_POLL_INTERVAL").pipe(
        Config.withDefault(defaultForgePollInterval),
        Config.map((interval) => Duration.max(interval, minForgePollInterval))
      )
      const forgeLoopbackOrigins = yield* Config.schema(
        Schema.fromJsonString(ForgeLoopbackOrigins),
        "KUNKODO_FORGE_LOOPBACK_ORIGINS"
      ).pipe(Config.withDefault({}))
      return CoordinatorConfig.of({
        port,
        listenHost,
        publicAddresses,
        allowedOrigins,
        dataDir,
        databaseUrl,
        engineerName,
        forgePollInterval,
        forgeLoopbackOrigins
      })
    })
  )
}
