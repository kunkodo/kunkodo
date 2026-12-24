import { ForgeItemRef, type WorkflowRunContext, WriteWorkflowPointerInput } from "@kunkodo/protocol"
import { Clock, Context, Effect, Latch, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { storeFailures } from "./StoreFailure.ts"
import { WorkflowEventOrigin, type WorkflowStateWrite } from "./WorkflowEventOrigin.ts"

const PointerJson = Schema.fromJsonString(WriteWorkflowPointerInput)
const Row = Schema.Struct({
  pointer: PointerJson,
  sentAt: Schema.NullOr(Schema.Finite),
  phase: Schema.Literals(["pending", "confirmed", "recorded", "refused"])
})

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const scope = yield* workflowCoordinatorScope
  const events = yield* WorkflowEventOrigin
  const changed = yield* Latch.make(false)
  const lookup = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Row,
    execute: (key) =>
      sql`SELECT pointer, phase, sent_at AS "sentAt" FROM workflow_outside_writes WHERE key = ${key}`
  })

  const ItemJson = Schema.fromJsonString(ForgeItemRef)
  const lookupTarget = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ item: ItemJson }),
    execute: (key) => sql`SELECT item FROM workflow_write_targets WHERE key = ${key}`
  })
  const getTarget = Effect.fn("WorkflowWriteJournal.getTarget")(
    function* (key: string) {
      return Option.getOrUndefined(yield* lookupTarget(key))?.item
    },
    Effect.catchTags(storeFailures("WorkflowWriteJournal.getTarget"))
  )
  const pinTarget = Effect.fn("WorkflowWriteJournal.pinTarget")(
    function* (key: string, item: ForgeItemRef) {
      const encoded = yield* Schema.encodeEffect(ItemJson)(item)
      yield* sql`INSERT INTO workflow_write_targets (key, item) VALUES (${key}, ${encoded})
        ON CONFLICT (key) DO NOTHING`
      return (yield* getTarget(key)) ?? item
    },
    Effect.catchTags(storeFailures("WorkflowWriteJournal.pinTarget"))
  )
  const addRefusal = SqlSchema.findOne({
    Request: Schema.String,
    Result: Schema.Struct({ refusals: Schema.Natural }),
    execute: (key) => sql`UPDATE workflow_write_targets SET refusals = refusals + 1
      WHERE key = ${key} RETURNING refusals`
  })
  /** Counts a step's rate limits, whose target is pinned: how many it has had. */
  const countRefusal = Effect.fn("WorkflowWriteJournal.countRefusal")(
    function* (key: string) {
      return (yield* addRefusal(key)).refusals
    },
    Effect.catchTag("NoSuchElementError", Effect.die),
    Effect.catchTags(storeFailures("WorkflowWriteJournal.countRefusal"))
  )
  const lookupPending = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Row,
    execute: (prefix) => sql`SELECT pointer, phase, sent_at AS "sentAt" FROM workflow_outside_writes
      WHERE key LIKE ${prefix + ":%"} AND phase = 'pending' LIMIT 1`
  })
  const pendingWrite = Effect.fn("WorkflowWriteJournal.pendingWrite")(
    function* (key: string) {
      return Option.getOrUndefined(yield* lookupPending(key))
    },
    Effect.catchTags(storeFailures("WorkflowWriteJournal.pendingWrite"))
  )

  const get = Effect.fn("WorkflowWriteJournal.get")(
    function* (key: string) {
      return Option.getOrUndefined(yield* lookup(key))
    },
    Effect.catchTags(storeFailures("WorkflowWriteJournal.get"))
  )
  const begin = Effect.fn("WorkflowWriteJournal.begin")(
    function* (
      key: string,
      run: WorkflowRunContext,
      pointer: WriteWorkflowPointerInput,
      state?: { readonly write: WorkflowStateWrite; readonly at: number }
    ) {
      const encoded = yield* Schema.encodeEffect(PointerJson)(pointer)
      const sentAt = yield* Clock.currentTimeMillis
      yield* sql`INSERT INTO workflow_outside_writes (key, pointer, phase, sent_at, coordinator_scope)
        VALUES (${key}, ${encoded}, 'pending', ${sentAt}, ${scope})
        ON CONFLICT (key) DO NOTHING`
      if (state !== undefined)
        yield* events.recordStateWrite(run.workflowId, key, state.write, state.at)
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowWriteJournal.begin"))
  )
  const discard = Effect.fn("WorkflowWriteJournal.discard")(
    function* (key: string) {
      yield* events.discardStateWrite(key)
      yield* sql`DELETE FROM workflow_outside_writes WHERE key = ${key} AND phase = 'pending'`
    },
    sql.withTransaction,
    Effect.catchTag("SqlError", storeFailures("WorkflowWriteJournal.discard").SqlError)
  )
  const advance = Effect.fn("WorkflowWriteJournal.advance")(
    function* (key: string, phase: "confirmed" | "recorded" | "refused") {
      yield* sql`UPDATE workflow_outside_writes SET phase = ${phase} WHERE key = ${key}`
    },
    Effect.tap(() => changed.open),
    Effect.catchTag("SqlError", storeFailures("WorkflowWriteJournal.advance").SqlError)
  )

  const duePointers = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ key: Schema.String }),
    execute: () =>
      sql`SELECT key FROM workflow_outside_writes WHERE phase = 'confirmed' AND coordinator_scope = ${scope} ORDER BY key`
  })(undefined)

  return {
    getTarget,
    pinTarget,
    countRefusal,
    pendingWrite,
    get,
    begin,
    discard,
    advance,
    duePointers,
    changed
  }
})

export class WorkflowWriteJournal extends Context.Service<
  WorkflowWriteJournal,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowWriteJournal") {
  static readonly layer = Layer.effect(this, make)
}
