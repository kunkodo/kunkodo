import { type AgentEvent, canonicalItemUrl, WorkflowId } from "@kunkodo/protocol"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { storeFailures } from "./StoreFailure.ts"

export { hasOwnWorkflowComment, workflowCommentMarker } from "@kunkodo/protocol"

/** Labels currently produce no event. State changes and transitions need a receipt. */
export type WorkflowStateWrite = {
  readonly itemUrl: string
  readonly state: string
  readonly status?: string
}

type RecordedEvent = { readonly event: AgentEvent; readonly createdAt: number }

// GitHub and Gitea have one state for a pull request and the issue it also is.
const stateItem = (url: string) => canonicalItemUrl(url).replace(/\/pulls?\/(\d+)$/, "/issues/$1")

/**
 * Which events a workflow's own writes caused (workflows 0011). No forge lets
 * a write mark a change of state, so a receipt says what the workflow set. It
 * holds in every workstream from the write until an event shows the item in
 * another state, which `ended_at` keeps: an event told late is still judged
 * by when it was recorded. Every time here is the Coordinator's: an event's is
 * when it recorded it, and a write's or a reading's is what it answered then
 * (`coordinatorTime`), so that this machine's clock decides nothing
 * (team-coordinator 0019).
 */
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const scope = yield* workflowCoordinatorScope
  const receipt = SqlSchema.findOneOption({
    Request: Schema.Struct({
      workflowId: WorkflowId,
      item: Schema.String,
      state: Schema.String,
      status: Schema.NullOr(Schema.String),
      at: Schema.Finite
    }),
    Result: Schema.Struct({ found: Schema.Literal(1) }),
    execute: ({ workflowId, item, state, status, at }) => sql`
      SELECT 1 AS found FROM workflow_state_writes
      WHERE coordinator_scope = ${scope} AND workflow_id = ${workflowId} AND item = ${item}
        AND state = ${state} AND status IS ${status}
        AND at <= ${at} AND (ended_at IS NULL OR ${at} < ended_at)
      LIMIT 1
    `
  })
  const recordStateWrite = Effect.fn("WorkflowEventOrigin.recordStateWrite")(
    function* (workflowId: WorkflowId, key: string, write: WorkflowStateWrite, at: number) {
      yield* sql`INSERT INTO workflow_state_writes
        (workflow_id, write_key, item, state, status, at, coordinator_scope)
      VALUES (${workflowId}, ${key}, ${stateItem(write.itemUrl)}, ${write.state},
        ${write.status ?? null}, ${at}, ${scope})
      ON CONFLICT (write_key) DO UPDATE
        SET at = excluded.at, unmade_at = NULL, ended_at = NULL`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.recordStateWrite").SqlError)
  )

  const discardStateWrite = Effect.fn("WorkflowEventOrigin.discardStateWrite")(
    function* (key: string) {
      yield* sql`DELETE FROM workflow_state_writes WHERE write_key = ${key}`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.discardStateWrite").SqlError)
  )

  /**
   * Notes at which time Kunkodo's own reading, after a write whose answer was lost,
   * found the item in another state. The write can still land, so the receipt
   * holds until `giveUp`.
   */
  const readUnmade = Effect.fn("WorkflowEventOrigin.readUnmade")(
    function* (key: string, at: number) {
      yield* sql`UPDATE workflow_state_writes SET unmade_at = ${at} WHERE write_key = ${key}`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.readUnmade").SqlError)
  )

  /** Ends the receipt of a write no longer waited for, as of the last such reading. */
  const giveUp = Effect.fn("WorkflowEventOrigin.giveUp")(
    function* (key: string) {
      yield* sql`UPDATE workflow_state_writes SET ended_at = unmade_at
        WHERE write_key = ${key} AND ended_at IS NULL`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.giveUp").SqlError)
  )

  /**
   * Ends the receipts of every workflow for an item that is now in another
   * state. Of a workflow's two writes soon after each other, the first can be
   * told of after the second was made. So its last write holds through an
   * event in the state of a write before it, whose receipt is live still.
   */
  const observe = Effect.fn("WorkflowEventOrigin.observe")(
    function* ({ event, createdAt }: RecordedEvent) {
      if (event.type !== "forge_state_changed") return
      const status = event.status ?? null
      yield* sql`UPDATE workflow_state_writes AS receipt SET ended_at = ${createdAt}
        WHERE coordinator_scope = ${scope} AND item = ${stateItem(event.item.url)} AND ended_at IS NULL AND at <= ${createdAt}
          AND (state <> ${event.state} OR status IS NOT ${status})
          AND (
            NOT EXISTS (
              SELECT 1 FROM workflow_state_writes AS own
              WHERE own.coordinator_scope = ${scope} AND own.workflow_id = receipt.workflow_id AND own.item = receipt.item
                AND own.state = ${event.state} AND own.status IS ${status}
                AND own.ended_at IS NULL AND own.at < receipt.at
            )
            OR EXISTS (
              SELECT 1 FROM workflow_state_writes AS own
              WHERE own.coordinator_scope = ${scope} AND own.workflow_id = receipt.workflow_id AND own.item = receipt.item
                AND own.state = ${event.state} AND own.status IS ${status}
                AND own.at > receipt.at AND own.at <= ${createdAt}
            )
          )`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowEventOrigin.observe").SqlError)
  )

  const ownWrite = Effect.fn("WorkflowEventOrigin.ownWrite")(
    function* ({ event, createdAt }: RecordedEvent, workflowId: WorkflowId) {
      if (event.type !== "forge_state_changed") return false
      const found = yield* receipt({
        workflowId,
        item: stateItem(event.item.url),
        state: event.state,
        status: event.status ?? null,
        at: createdAt
      })
      return Option.isSome(found)
    },
    Effect.catchTags(storeFailures("WorkflowEventOrigin.ownWrite"))
  )

  return { observe, ownWrite, recordStateWrite, discardStateWrite, readUnmade, giveUp }
})

export class WorkflowEventOrigin extends Context.Service<
  WorkflowEventOrigin,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowEventOrigin") {
  static readonly layer = Layer.effect(this, make)
}
