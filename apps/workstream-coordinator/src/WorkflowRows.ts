import {
  agentEventKinds,
  ChangeCursor,
  EnablementId,
  ManagerId,
  Timestamp,
  WorkflowId,
  WorkflowNotFound,
  WorkflowVersion,
  WorkflowVersionNumber
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"

export const StoredWorkflowVersion = Schema.fromJsonString(WorkflowVersion)

const VersionKey = Schema.Struct({ workflowId: WorkflowId, version: WorkflowVersionNumber })

/** An event kind an enabled workflow follows, and since when with no break. */
const FollowedKind = Schema.Struct({ kind: Schema.Literals(agentEventKinds), since: Timestamp })

/**
 * What is kept of an enablement apart from its subscriptions, which end
 * (workflows 0009): whose it is and of which workflow, for good; how many
 * changes of what it follows were applied; the kinds it follows now, none
 * when it follows nothing; and when it was disabled.
 */
const Enablement = Schema.Struct({
  enablementId: EnablementId,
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
        SELECT enablement_id AS "enablementId", manager_id AS "managerId",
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
          (enablement_id, manager_id, workflow_id, revision, kinds_json, disabled_at)
        VALUES (${row.enablementId}, ${row.managerId}, ${row.workflowId}, ${row.revision},
                ${row.kinds}, ${row.disabledAt})
        ON CONFLICT (enablement_id) DO UPDATE
        SET revision = excluded.revision, kinds_json = excluded.kinds_json,
            disabled_at = excluded.disabled_at
      `
  })

  return {
    findEnablement,
    saveEnablement,
    requireVersion: Effect.fnUntraced(function* (workflowId: WorkflowId, version: number) {
      const found = yield* findVersion({ workflowId, version })
      if (Option.isNone(found)) return yield* new WorkflowNotFound({ workflowId, version })
      return found.value.version
    })
  }
}
