import { dataDirectory } from "@kunkodo/data-directory"
import { AllowedOrigin } from "@kunkodo/local-server"
import { Config, Context, Effect, Layer } from "effect"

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
