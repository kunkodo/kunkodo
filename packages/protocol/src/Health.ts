import { Schema } from "effect"

/**
 * What every service's `Health` RPC returns: whether it is up, and which
 * build of it is running.
 */
export const HealthStatus = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String
})
export type HealthStatus = typeof HealthStatus.Type
