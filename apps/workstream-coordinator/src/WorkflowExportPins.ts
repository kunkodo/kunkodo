import {
  EnablementId,
  EnablementMismatch,
  type StoreError,
  type WorkflowExportPin
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import { ownTransaction } from "./ChangeLog.ts"
import { OwningMachine } from "./SessionMachines.ts"
import { storeFailures } from "./StoreFailure.ts"
import { makeWorkflowRows } from "./WorkflowRows.ts"

export const makeWorkflowExportPins = (sql: SqlClient.SqlClient) => {
  const rows = makeWorkflowRows(sql)
  const find = SqlSchema.findOneOption({
    Request: EnablementId,
    Result: Schema.Struct({ machine: OwningMachine, operation: Schema.Natural }),
    execute: (id) => sql`
      SELECT machine_id AS machine, operation FROM workflow_export_pins WHERE enablement_id = ${id}
    `
  })
  return Effect.fn("WorkflowExportPins.report")(
    function* (
      machine: OwningMachine,
      authorize: Effect.Effect<void, StoreError>,
      {
        enablementId,
        workstreamId,
        workflowId,
        version,
        operation,
        active
      }: typeof WorkflowExportPin.Type
    ) {
      yield* authorize
      yield* rows.requireMachine(machine, enablementId)
      const prior = yield* find(enablementId)
      if (Option.isSome(prior)) {
        if (prior.value.machine !== machine)
          return yield* new EnablementMismatch({ enablementId, problem: "other_manager" })
        if (prior.value.operation >= operation) return
      }
      yield* sql`
        INSERT INTO workflow_export_pins
          (enablement_id, machine_id, workstream_id, workflow_id, version, operation, active)
        VALUES (${enablementId}, ${machine}, ${workstreamId}, ${workflowId},
                ${version}, ${operation}, ${active ? 1 : 0})
        ON CONFLICT (enablement_id) DO UPDATE SET workstream_id = excluded.workstream_id,
          workflow_id = excluded.workflow_id, version = excluded.version,
          operation = excluded.operation, active = excluded.active
      `
      yield* sql`UPDATE workflow_export_revision SET revision = revision + 1`
    },
    ownTransaction(sql),
    Effect.catchTags(storeFailures("WorkflowExportPins.report"))
  )
}
