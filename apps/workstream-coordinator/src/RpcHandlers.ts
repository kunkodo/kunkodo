import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { ClientCoordinatorRpcs, ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import packageJson from "../package.json" with { type: "json" }

const health = () => Effect.succeed({ status: "ok" as const, version: packageJson.version })

export const ClientServerRpcs = ClientCoordinatorRpcs.middleware(HideDefects)
export const ManagerServerRpcs = ManagerCoordinatorRpcs.middleware(HideDefects)

/** Handlers for the client ↔ Coordinator RPC group. */
export const ClientRpcHandlersLive = ClientServerRpcs.toLayer(
  Effect.gen(function* () {
    const shutdown = yield* Shutdown
    return ClientServerRpcs.of({
      Health: health,
      Shutdown: () => Effect.as(shutdown.request, {})
    })
  })
)

/** Handlers for the Agent Manager ↔ Coordinator RPC group. */
export const ManagerRpcHandlersLive = ManagerServerRpcs.toLayer({
  Health: health
})
