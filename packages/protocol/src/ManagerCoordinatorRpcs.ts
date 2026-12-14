import { Rpc, RpcGroup } from "effect/rpc"
import { HealthStatus } from "./Health.ts"

/**
 * Agent Manager ↔ Workstream Coordinator (decision 0021). The Agent Manager
 * is always the client; the Coordinator never calls it. Only `Health`
 * exists so far: the cursor event feed is declared here once it is built.
 */
export const ManagerCoordinatorRpcs = RpcGroup.make(Rpc.make("Health", { success: HealthStatus }))
