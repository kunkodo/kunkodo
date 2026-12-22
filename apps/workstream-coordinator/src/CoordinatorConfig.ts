import { dataDirectory } from "@kunkodo/data-directory"
import { AllowedOrigin } from "@kunkodo/local-server"
import { AgentName, integrationKeyOfHost } from "@kunkodo/protocol"
import { Config, Context, Duration, Effect, Layer, Schema } from "effect"
import { userInfo } from "node:os"

// The name that the engineer's entries are written under when none is set.
const osUserName = Effect.try(() => userInfo().username).pipe(
  Effect.map((name) => (name === "" ? "engineer" : name)),
  // Some systems have no user record for the process: the name only labels
  // the engineer's own entries, so a placeholder will do.
  Effect.orElseSucceed(() => "engineer")
)

/** How long the poller waits between rounds at a host, unless told otherwise. */
export const defaultForgePollInterval = Duration.seconds(60)
const minForgePollInterval = Duration.seconds(10)

const LoopbackOrigin = Schema.String.check(
  Schema.makeFilter((value: string) => {
    if (URL.canParse(value)) {
      const url = new URL(value)
      if (
        value === url.origin &&
        url.protocol === "http:" &&
        (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
      )
        return true
    }
    return "expected a loopback HTTP origin such as http://127.0.0.1:8888"
  })
)

// Every key is checked: a record of a key schema would drop a key that does
// not match, and that host's requests would go to the real forge (0016).
const LoopbackOrigins = Schema.Record(Schema.String, LoopbackOrigin).check(
  Schema.makeFilter((origins: Readonly<Record<string, string>>) => {
    const wrong = Object.keys(origins).find((host) => integrationKeyOfHost(host)?.host !== host)
    return (
      wrong === undefined ||
      `expected a forge host as Kunkodo spells it, such as github.com or git.example:3000, not ${JSON.stringify(wrong)}`
    )
  })
)

/**
 * The Coordinator's settings, read from the environment:
 *
 * - `KUNKODO_COORDINATOR_PORT`: HTTP port on 127.0.0.1 (default 7430).
 * - `KUNKODO_COORDINATOR_ALLOWED_ORIGINS`: additional web origins,
 *   separated by commas. Empty by default.
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file lives in its
 *   `workstream-coordinator` folder. Defaults to the OS app-data location
 *   (decision 0031, see `@kunkodo/data-directory`).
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
    readonly allowedOrigins: ReadonlyArray<string>
    readonly dataDir: string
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
      const allowedOrigins = yield* Config.Array(
        AllowedOrigin,
        "KUNKODO_COORDINATOR_ALLOWED_ORIGINS"
      ).pipe(Config.withDefault([]))
      const dataDir = yield* dataDirectory("workstream-coordinator")
      const engineerName = yield* Config.schema(AgentName, "KUNKODO_ENGINEER_NAME").pipe(
        Config.withDefault(yield* osUserName)
      )
      const forgePollInterval = yield* Config.Duration("KUNKODO_FORGE_POLL_INTERVAL").pipe(
        Config.withDefault(defaultForgePollInterval),
        Config.map((interval) => Duration.max(interval, minForgePollInterval))
      )
      const forgeLoopbackOrigins = yield* Config.schema(
        Schema.fromJsonString(LoopbackOrigins),
        "KUNKODO_FORGE_LOOPBACK_ORIGINS"
      ).pipe(Config.withDefault({}))
      return CoordinatorConfig.of({
        port,
        allowedOrigins,
        dataDir,
        engineerName,
        forgePollInterval,
        forgeLoopbackOrigins
      })
    })
  )
}
