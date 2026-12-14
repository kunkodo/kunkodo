import { Rpc, RpcGroup } from "effect/rpc"
import { HealthStatus } from "./Health.ts"

/**
 * Client ↔ Agent Manager (decision 0021): sessions, agent output streams,
 * terminals and permission prompts. Only `Health` exists so far.
 */
export const ClientManagerRpcs = RpcGroup.make(Rpc.make("Health", { success: HealthStatus }))
