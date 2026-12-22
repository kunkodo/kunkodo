import { AgentError, type AgentKind } from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"
import type { AgentDriver } from "./AgentDriver.ts"

/** What the engineer sees an agent called on what it writes. */
export const authorNames: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex" }

/** The driver for each agent kind this Agent Manager can run. */
export class AgentDrivers extends Context.Service<
  AgentDrivers,
  {
    /** Fails when the protocol knows the kind and this build has no driver for it. */
    get(agent: AgentKind): Effect.Effect<AgentDriver, AgentError>
  }
>()("kunkodo/agent-manager/AgentDrivers") {
  static readonly layer = (drivers: ReadonlyArray<AgentDriver>) =>
    Layer.succeed(
      AgentDrivers,
      AgentDrivers.of({
        get: Effect.fn("AgentDrivers.get")(function* (agent: AgentKind) {
          const driver = drivers.find(({ kind }) => kind === agent)
          if (driver === undefined) {
            return yield* new AgentError({
              agent,
              message: `This Agent Manager has no driver for ${agent}`
            })
          }
          return driver
        })
      })
    )
}
