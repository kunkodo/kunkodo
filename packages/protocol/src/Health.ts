import { Schema } from "effect"
import { ChangeLogId } from "./Ids.ts"
import { Timestamp } from "./Session.ts"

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

/**
 * What an Agent Manager is told besides (team-coordinator 0004): where the
 * log ends, since a cursor past it was read from another log, as when a
 * backup was restored; and the Coordinator's clock, for what the Agent
 * Manager compares with the times of its events. Coordinators before 0.9.0
 * leave both out, and so does one that cannot read its log's end.
 */
export const ManagerCoordinatorHealth = Schema.Struct({
  ...CoordinatorHealth.fields,
  headCursor: Schema.optionalKey(Schema.Natural),
  time: Schema.optionalKey(Timestamp)
})
export type ManagerCoordinatorHealth = typeof ManagerCoordinatorHealth.Type
