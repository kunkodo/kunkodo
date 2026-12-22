import {
  ChangeCursor,
  WorkflowId,
  WorkflowNotFound,
  WorkflowVersion,
  WorkflowVersionNumber
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"

export const StoredWorkflowVersion = Schema.fromJsonString(WorkflowVersion)

const VersionKey = Schema.Struct({ workflowId: WorkflowId, version: WorkflowVersionNumber })

/** What every store reads of the library of workflows (workflows 0002). */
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

  return {
    requireVersion: Effect.fnUntraced(function* (workflowId: WorkflowId, version: number) {
      const found = yield* findVersion({ workflowId, version })
      if (Option.isNone(found)) return yield* new WorkflowNotFound({ workflowId, version })
      return found.value.version
    })
  }
}
