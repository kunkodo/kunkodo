import { assert, it } from "@effect/vitest"
import {
  EnablementId,
  WorkflowId,
  WorkflowRunId,
  WorkstreamId,
  type WorkflowRunContext
} from "@kunkodo/protocol"
import { Effect, Layer, Option, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { WorkflowStore } from "./WorkflowStore.ts"
import { seedProject, TestStores } from "./test/TestStores.ts"

const TestLive = WorkflowStore.layer.pipe(Layer.provideMerge(TestStores))
const context = Effect.map(seedProject(), ({ id: projectId }): WorkflowRunContext => ({
  projectId,
  runId: WorkflowRunId.make("manual:review"),
  enablementId: EnablementId.make("01a29e15-8a35-7399-a92d-bd877c493730"),
  workflowId: WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493731"),
  workflowName: "Example",
  version: 1,
  workstreamId: WorkstreamId.make("01a29e15-8a35-7399-a92d-bd877c493732"),
  trigger: { type: "manual" }
}))

it.effect("publishes cancellation while the run's turn is still being stopped", () =>
  Effect.gen(function* () {
    const store = yield* WorkflowStore
    const run = yield* context
    yield* store.reserve(run, {
      name: "Example",
      trigger: { type: "manual" },
      steps: [
        {
          type: "agent",
          id: "review",
          agent: "claude",
          mode: "default",
          prompt: "Review",
          session: "new"
        }
      ]
    })
    yield* store.requestCancel(run.runId)
    assert.strictEqual((yield* store.read(run.runId)).run.state, "cancelling")
    const update = yield* store.updates(1).pipe(Stream.runHead)
    const change = Option.getOrUndefined(update)?.change
    assert.strictEqual(change?.type === "run_status" && change.status.state, "cancelling")
  }).pipe(Effect.provide(TestLive))
)

it.effect("bounds feed storage and asks a reader behind retention to reload snapshots", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const store = yield* WorkflowStore
    yield* sql`
      WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n < 2050)
      INSERT INTO workflow_run_updates (change) SELECT '{"type":"future"}' FROM rows
    `
    const sizes = yield* sql`SELECT COUNT(*) AS count FROM workflow_run_updates`
    assert.deepStrictEqual(sizes, [{ count: 2048 }])
    assert.deepStrictEqual(Option.getOrUndefined(yield* store.updates(1).pipe(Stream.runHead)), {
      cursor: 2050,
      change: { type: "reset" }
    })
  }).pipe(Effect.provide(TestLive))
)
