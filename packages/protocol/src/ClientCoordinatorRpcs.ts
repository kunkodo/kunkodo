import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { HealthStatus } from "./Health.ts"

/**
 * Client ↔ Workstream Coordinator (decision 0021): workstreams, entries,
 * decisions and the inbox.
 */
export const ClientCoordinatorRpcs = RpcGroup.make(
  Rpc.make("Health", { success: HealthStatus }),
  Rpc.make("Shutdown", { payload: Schema.Void, success: Schema.Struct({}), error: Schema.Never })
)
