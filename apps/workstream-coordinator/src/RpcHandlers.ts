import { ClientCoordinatorRpcs, ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import packageJson from "../package.json" with { type: "json" }

const health = () => Effect.succeed({ status: "ok" as const, version: packageJson.version })

/** Handlers for the client ↔ Coordinator RPC group. */
export const ClientRpcHandlersLive = ClientCoordinatorRpcs.toLayer({
  Health: health
})

/** Handlers for the Agent Manager ↔ Coordinator RPC group. */
export const ManagerRpcHandlersLive = ManagerCoordinatorRpcs.toLayer({
  Health: health
})
