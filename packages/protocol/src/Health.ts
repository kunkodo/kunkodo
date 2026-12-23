import { Schema } from "effect"
import { ChangeLogId } from "./Ids.ts"

/**
 * What every service's `Health` RPC returns: whether it is up, and which
 * build of it is running.
 */
export const HealthStatus = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String
})
export type HealthStatus = typeof HealthStatus.Type

/**
 * What the Coordinator's `Health` returns, to clients and Agent Managers
 * alike: with which change log it serves, so that a cursor kept from another
 * is not used on it (team-coordinator 0004). Coordinators before 0.9.0 leave
 * it out.
 */
export const CoordinatorHealth = Schema.Struct({
  ...HealthStatus.fields,
  changeLogId: Schema.optionalKey(ChangeLogId)
})
export type CoordinatorHealth = typeof CoordinatorHealth.Type
