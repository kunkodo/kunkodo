import {
  agentEventKinds,
  ChangeCursor,
  EnablementId,
  EnablementMismatch,
  ManagerId,
  Timestamp,
  WorkflowId,
  WorkflowNotFound,
  WorkflowVersion,
  WorkflowVersionNumber
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import { OwningMachine } from "./SessionMachines.ts"

export const StoredWorkflowVersion = Schema.fromJsonString(WorkflowVersion)

const VersionKey = Schema.Struct({ workflowId: WorkflowId, version: WorkflowVersionNumber })

/** An event kind an enabled workflow follows, and since when with no break. */
const FollowedKind = Schema.Struct({ kind: Schema.Literals(agentEventKinds), since: Timestamp })

/**
 * What is kept of an enablement apart from its subscriptions, which end
 * (workflows 0009): which machine it is on, how that one's Agent Manager is
 * named and which workflow it is of, for good; how many changes of what it
 * follows were applied; the kinds it follows now, none when it follows
 * nothing; and when it was disabled.
 */
const Enablement = Schema.Struct({
  enablementId: EnablementId,
  machine: OwningMachine,
  managerId: ManagerId,
  workflowId: WorkflowId,
  revision: Schema.Natural,
  kinds: Schema.fromJsonString(Schema.Array(FollowedKind)),
  disabledAt: Schema.NullOr(Timestamp)
})
export type Enablement = typeof Enablement.Type

/** What the stores read of the library of workflows, and of enablements. */
export const makeWorkflowRows = (sql: SqlClient.SqlClient) => {
  const findVersion = SqlSchema.findOneOption({
    Request: VersionKey,
    Result: Schema.Struct({ version: StoredWorkflowVersion, cursor: ChangeCursor }),
    execute: ({ workflowId, version }) =>
      sql`
        SELECT version_json AS version, cursor FROM workflow_versions
        WHERE workflow_id = ${workflowId} AND version = ${version}
      `
  })

  const findEnablement = SqlSchema.findOneOption({
    Request: EnablementId,
    Result: Enablement,
    execute: (id) =>
      sql`
        SELECT enablement_id AS "enablementId", machine_id AS machine, manager_id AS "managerId",
               workflow_id AS "workflowId", revision, kinds_json AS kinds,
               disabled_at AS "disabledAt"
        FROM workflow_enablements WHERE enablement_id = ${id}
      `
  })

  const saveEnablement = SqlSchema.void({
    Request: Enablement,
    execute: (row) =>
      sql`
        INSERT INTO workflow_enablements
          (enablement_id, machine_id, manager_id, workflow_id, revision, kinds_json, disabled_at)
        VALUES (${row.enablementId}, ${row.machine}, ${row.managerId}, ${row.workflowId}, ${row.revision},
                ${row.kinds}, ${row.disabledAt})
        ON CONFLICT (enablement_id) DO UPDATE
        SET revision = excluded.revision, kinds_json = excluded.kinds_json,
            disabled_at = excluded.disabled_at
      `
  })

  return {
    findEnablement,
    saveEnablement,
    /** Refuses a write for an enablement of another machine's. */
    requireMachine: Effect.fnUntraced(function* (
      machine: OwningMachine,
      enablementId: EnablementId
    ) {
      const found = yield* findEnablement(enablementId)
      if (Option.isSome(found) && found.value.machine !== machine) {
        return yield* new EnablementMismatch({ enablementId, problem: "other_manager" })
      }
    }),
    /**
     * The enablement as it is, which keeps its Agent Manager and its workflow;
     * a new one of theirs if the Coordinator has not seen it, which the caller
     * saves.
     */
    requireEnablement: Effect.fnUntraced(function* (
      machine: OwningMachine,
      {
        managerId,
        enablementId,
        workflowId
      }: Pick<Enablement, "managerId" | "enablementId" | "workflowId">
    ) {
      const found = Option.getOrUndefined(yield* findEnablement(enablementId))
      if (found === undefined) {
        const enablement: Enablement = {
          enablementId,
          machine,
          managerId,
          workflowId,
          revision: 0,
          kinds: [],
          disabledAt: null
        }
        return enablement
      }
      if (found.managerId !== managerId) {
        return yield* new EnablementMismatch({ enablementId, problem: "other_manager" })
      }
      if (found.workflowId !== workflowId) {
        return yield* new EnablementMismatch({ enablementId, problem: "other_workflow" })
      }
      return found
    }),
    requireVersion: Effect.fnUntraced(function* (workflowId: WorkflowId, version: number) {
      const found = yield* findVersion({ workflowId, version })
      if (Option.isNone(found)) return yield* new WorkflowNotFound({ workflowId, version })
      return found.value.version
    })
  }
}
