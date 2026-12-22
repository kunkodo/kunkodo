import {
  type AgentEvent,
  canonicalItemUrl,
  WorkflowRequestError,
  EventId,
  type ManagerId,
  WorkflowId,
  type WorkflowStepOrigin,
  WorkstreamId
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

/** The marker step 5 stores on the comment itself, including across retries. */
export const workflowCommentMarker = (
  managerId: ManagerId,
  workflowId: WorkflowId,
  step: WorkflowStepOrigin
) =>
  `<!-- kunkodo-workflow:${managerId}:${workflowId}:${step.runId}:${step.stepId}:${step.iteration} -->`

const commentMarker =
  /<!-- kunkodo-workflow:[a-z0-9_-]+:([a-f0-9-]+):[a-z0-9_:.-]+:[a-z0-9_-]+:[0-9]+ -->/gi
const hasOwnWorkflowComment = (event: AgentEvent, workflowId: WorkflowId) =>
  event.type === "forge_comment_added" &&
  Array.from(event.body.matchAll(commentMarker)).some((match) => match[1] === workflowId)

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
      ON CONFLICT DO NOTHING`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.recordStateWrite").SqlError)
  )

  const claimAgentComment = SqlSchema.findOneOption({
    Request: Schema.Struct({
      workflowId: WorkflowId,
      workstreamId: WorkstreamId,
      itemUrl: Schema.String,
      eventId: EventId,
      at: Schema.Finite
    }),
    Result: Schema.Struct({ eventId: EventId }),
    execute: ({ workflowId, workstreamId, itemUrl, eventId, at }) => sql`
      UPDATE workflow_agent_comments SET event_id = ${eventId}
      WHERE rowid = (
        SELECT rowid FROM workflow_agent_comments
        WHERE workflow_id = ${workflowId} AND workstream_id = ${workstreamId}
          AND (event_id = ${eventId} OR (event_id IS NULL AND item_url = ${itemUrl}
            AND ${at} BETWEEN started_at AND recorded_at + ${receiptLifetime}))
        ORDER BY event_id IS NULL, started_at, rowid LIMIT 1
      )
      RETURNING event_id AS eventId
    `
  })
  const runningAgent = SqlSchema.findOneOption({
    Request: Schema.Struct({
      workflowId: WorkflowId,
      workstreamId: WorkstreamId,
      at: Schema.Finite
    }),
    Result: Schema.Struct({ found: Schema.Literal(1) }),
    execute: ({ workflowId, workstreamId, at }) => sql`
      SELECT 1 AS found FROM workflow_runs r JOIN workflow_steps s ON s.run_id = r.id
      WHERE json_extract(r.value, '$.workflowId') = ${workflowId}
        AND json_extract(r.value, '$.workstreamId') = ${workstreamId}
        AND json_extract(r.value, '$.endedAt') IS NULL
        AND json_extract(s.value, '$.type') = 'agent'
        AND json_extract(s.value, '$.endedAt') IS NULL
        AND json_extract(s.value, '$.startedAt') <= ${at}
      LIMIT 1
    `
  })

  const ownWrite = Effect.fn("WorkflowEventOrigin.ownWrite")(
    function* (
      record: { readonly event: AgentEvent; readonly id: EventId; readonly createdAt: number },
      workflowId: WorkflowId
    ) {
      const { event, id, createdAt } = record
      if (event.type === "forge_comment_added") {
        if (hasOwnWorkflowComment(event, workflowId)) return true
        const fields = { workflowId, workstreamId: event.workstreamId, at: createdAt }
        const found = yield* claimAgentComment({
          ...fields,
          itemUrl: canonicalItemUrl(event.item.url),
          eventId: id
        })
        if (Option.isSome(found)) return true
        // Agent pointers are recorded at the turn boundary. Give a running
        // turn time to produce its receipts before classifying its event.
        const now = yield* Clock.currentTimeMillis
        if (now - createdAt < receiptLifetime && Option.isSome(yield* runningAgent(fields)))
          return yield* new WorkflowRequestError({
            message: "Waiting for the workflow's running agent turn to record its comment pointers."
          })
        return false
      }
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

  return { ownWrite, recordStateWrite }
})

export class WorkflowEventOrigin extends Context.Service<
  WorkflowEventOrigin,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowEventOrigin") {
  static readonly layer = Layer.effect(this, make)
}
