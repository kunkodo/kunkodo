import { dataDirectory } from "@kunkodo/data-directory"
import { Config, Context, Effect, Layer, Schema } from "effect"

/**
 * A web origin as a browser writes it in the `Origin` header: a scheme and a
 * host, in lower case, with no path. `null` and `file://` are not accepted:
 * they name no page in particular, so allowing one would let in every local
 * HTML file, sandboxed frame and other app that sends it.
 */
export const AllowedOrigin = Schema.String.check(
  Schema.isPattern(/^(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s/A-Z]+$/, {
    expected: "an origin such as https://client.example, without a path, and not null or file://"
  })
)

/**
 * The Agent Manager's settings, read from the environment:
 *
 * - `KUNKODO_AGENT_MANAGER_PORT`: HTTP port (default 7420). Always on loopback:
 *   there is no setting for the address (see `ConnectionGuard`).
 * - `KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS`: web origins, besides the desktop
 *   app's, whose pages may connect when they prove the client token,
 *   separated by commas. A page that connects can run commands as the user.
 *   Empty by default.
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file and the client
 *   token live in its `agent-manager` folder. Defaults to the OS app-data
 *   location (decision 0031, see `@kunkodo/data-directory`).
 */
export class AgentManagerConfig extends Context.Service<
  AgentManagerConfig,
  {
    readonly port: number
    readonly allowedOrigins: ReadonlyArray<string>
    readonly dataDir: string
  }
>()("kunkodo/agent-manager/AgentManagerConfig") {
  static readonly layer = Layer.effect(
    AgentManagerConfig,
    Effect.gen(function* () {
      const port = yield* Config.Port("KUNKODO_AGENT_MANAGER_PORT").pipe(Config.withDefault(7420))
      const allowedOrigins = yield* Config.Array(
        AllowedOrigin,
        "KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS"
      ).pipe(Config.withDefault([]))
      const dataDir = yield* dataDirectory("agent-manager")
      return AgentManagerConfig.of({ port, allowedOrigins, dataDir })
    })
  )
}
