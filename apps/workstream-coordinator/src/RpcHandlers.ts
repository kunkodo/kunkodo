import { AgentManagerCoordinatorRpcs, CoordinatorRpcs } from "@kunkodo/protocol"
import { Effect, Stream } from "effect"
import packageJson from "../package.json" with { type: "json" }

const health = () => Effect.succeed({ status: "ok" as const, version: packageJson.version })

/** Handlers for the client ↔ Coordinator RPC group. */
export const ClientRpcHandlersLive = CoordinatorRpcs.toLayer({
  Health: health
})

/** Handlers for the Agent Manager ↔ Coordinator RPC group. */
export const AgentManagerRpcHandlersLive = AgentManagerCoordinatorRpcs.toLayer({
  Health: health,
  // Not implemented yet: only its shape is declared, in
  // `packages/protocol`. The real feed opens the live subscription, replays
  // the events after `afterCursor`, drops duplicates by cursor and merges
  // the two (decision 0021). Until then a call fails as a defect.
  Feed: () => Stream.die("The Coordinator's event feed is not implemented yet")
})
