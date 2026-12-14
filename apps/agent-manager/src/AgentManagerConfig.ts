import { Config, Context, Effect, Layer } from "effect"
import { fileURLToPath } from "node:url"

/**
 * The Agent Manager's settings, read from the environment:
 *
 * - `KUNKODO_AGENT_MANAGER_PORT`: HTTP port (default 7420).
 * - `KUNKODO_AGENT_MANAGER_DATA_DIR`: where its SQLite file lives (default
 *   `.kunkodo-data/agent-manager` under the working directory).
 * - `KUNKODO_AGENT_MANAGER_UI_DIR`: the built browser bundle to serve
 *   (default `../public` next to the built server, i.e. `dist/public`).
 */
export class AgentManagerConfig extends Context.Service<
  AgentManagerConfig,
  {
    readonly port: number
    readonly dataDir: string
    readonly uiDir: string
  }
>()("kunkodo/agent-manager/AgentManagerConfig") {
  static readonly layer = Layer.effect(
    AgentManagerConfig,
    Effect.gen(function* () {
      const port = yield* Config.Port("KUNKODO_AGENT_MANAGER_PORT").pipe(Config.withDefault(7420))
      const dataDir = yield* Config.String("KUNKODO_AGENT_MANAGER_DATA_DIR").pipe(
        Config.withDefault(".kunkodo-data/agent-manager")
      )
      const uiDir = yield* Config.String("KUNKODO_AGENT_MANAGER_UI_DIR").pipe(
        Config.withDefault(fileURLToPath(new URL("../public", import.meta.url)))
      )
      return AgentManagerConfig.of({ port, dataDir, uiDir })
    })
  )
}
