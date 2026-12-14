import { Rpc, RpcGroup } from "effect/rpc"
import { HealthStatus } from "./Health.ts"

/**
 * Client ↔ Workstream Coordinator (decision 0021): workstreams, entries,
 * decisions and the inbox. Only `Health` exists so far.
 */
export const ClientCoordinatorRpcs = RpcGroup.make(Rpc.make("Health", { success: HealthStatus }))
