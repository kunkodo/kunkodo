import { type AgentEvent, EventId, WorkflowId, WorkstreamId } from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

export { hasOwnWorkflowComment, workflowCommentMarker } from "@kunkodo/protocol"

/** Labels currently produce no event. State changes and transitions need a receipt. */
export type WorkflowStateWrite = {
  readonly itemUrl: string
  readonly state: string
  readonly status?: string
}

// Forge pollers cannot put a marker on a state change. A receipt matches one
// subsequent event with the intended state, on the same item and workstream.
const receiptLifetime = 10 * 60 * 1000

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const receipt = SqlSchema.findOneOption({
    Request: Schema.Struct({
      workflowId: WorkflowId,
      workstreamId: WorkstreamId,
      eventId: EventId,
      itemUrl: Schema.String,
      state: Schema.String,
      status: Schema.NullOr(Schema.String),
      before: Schema.Finite
    }),
    Result: Schema.Struct({ key: Schema.String, eventId: Schema.NullOr(EventId) }),
    execute: ({ workflowId, workstreamId, eventId, itemUrl, state, status, before }) => sql`
      SELECT write_key AS key, event_id AS eventId FROM workflow_state_writes
      WHERE workflow_id = ${workflowId} AND workstream_id = ${workstreamId}
        AND (event_id = ${eventId} OR (
          event_id IS NULL AND item_url = ${itemUrl} AND state = ${state}
          AND status IS ${status} AND at BETWEEN ${before - receiptLifetime} AND ${before}
        ))
      ORDER BY event_id IS NULL, at, write_key LIMIT 1
    `
  })
  const recordStateWrite = Effect.fn("WorkflowEventOrigin.recordStateWrite")(
    function* (
      workflowId: WorkflowId,
      workstreamId: WorkstreamId,
      key: string,
      write: WorkflowStateWrite
    ) {
      const at = yield* Clock.currentTimeMillis
      yield* sql`INSERT INTO workflow_state_writes (workflow_id, workstream_id, write_key, item_url, state, status, at)
      VALUES (${workflowId}, ${workstreamId}, ${key}, ${write.itemUrl}, ${write.state}, ${write.status ?? null}, ${at})
      ON CONFLICT (workflow_id, write_key) DO UPDATE SET at = excluded.at
      WHERE workflow_state_writes.event_id IS NULL`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.recordStateWrite").SqlError)
  )

  const discardStateWrite = Effect.fn("WorkflowEventOrigin.discardStateWrite")(
    function* (workflowId: WorkflowId, key: string) {
      yield* sql`DELETE FROM workflow_state_writes
        WHERE workflow_id = ${workflowId} AND write_key = ${key} AND event_id IS NULL`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.discardStateWrite").SqlError)
  )

  const ownWrite = Effect.fn("WorkflowEventOrigin.ownWrite")(
    function* (
      record: { readonly event: AgentEvent; readonly id: EventId; readonly createdAt: number },
      workflowId: WorkflowId
    ) {
      const { event, id, createdAt } = record
      if (event.type !== "forge_state_changed") return false
      const found = yield* receipt({
        workflowId,
        workstreamId: event.workstreamId,
        eventId: id,
        itemUrl: event.item.url,
        state: event.state,
        status: event.status ?? null,
        before: createdAt
      })
      if (Option.isNone(found)) return false
      if (found.value.eventId === null)
        yield* sql`UPDATE workflow_state_writes SET event_id = ${id}
        WHERE workflow_id = ${workflowId} AND write_key = ${found.value.key}`
      return true
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowEventOrigin.ownWrite"))
  )

  return { ownWrite, recordStateWrite, discardStateWrite }
})

export class WorkflowEventOrigin extends Context.Service<
  WorkflowEventOrigin,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowEventOrigin") {
  static readonly layer = Layer.effect(this, make)
}
