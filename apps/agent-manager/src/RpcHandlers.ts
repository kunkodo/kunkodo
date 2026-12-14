import { ClientManagerRpcs } from "@kunkodo/protocol"
import { Effect } from "effect"
import packageJson from "../package.json" with { type: "json" }

/** Handlers for the client ↔ Agent Manager RPC group. */
export const RpcHandlersLive = ClientManagerRpcs.toLayer({
  Health: () => Effect.succeed({ status: "ok", version: packageJson.version })
})
