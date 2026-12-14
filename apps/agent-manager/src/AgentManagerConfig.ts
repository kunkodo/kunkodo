import { dataDirectory } from "@kunkodo/protocol/DataDirectory"
import { Config, Context, Effect, Layer } from "effect"

/**
 * The Agent Manager's settings, read from the environment:
 *
 * - `KUNKODO_AGENT_MANAGER_PORT`: HTTP port (default 7420).
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file lives in its
 *   `agent-manager` folder. Defaults to the OS app-data location
 *   (decision 0031, see `@kunkodo/protocol/DataDirectory`).
 */
export class AgentManagerConfig extends Context.Service<
  AgentManagerConfig,
  {
    readonly port: number
    readonly dataDir: string
  }
>()("kunkodo/agent-manager/AgentManagerConfig") {
  static readonly layer = Layer.effect(
    AgentManagerConfig,
    Effect.gen(function* () {
      const port = yield* Config.Port("KUNKODO_AGENT_MANAGER_PORT").pipe(Config.withDefault(7420))
      const dataDir = yield* dataDirectory("agent-manager")
      return AgentManagerConfig.of({ port, dataDir })
    })
  )
}
