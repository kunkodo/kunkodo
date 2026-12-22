import { assert, it } from "@effect/vitest"
import {
  EnablementId,
  type WorkflowDefinitionInput,
  WorkflowId,
  WorkflowRunId,
  WorkstreamId,
  type WorkflowRunContext,
  type WorkflowRunPageCursor
} from "@kunkodo/protocol"
import { Effect, Layer, Option, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { WorkflowStore } from "./WorkflowStore.ts"
import { seedProject, TestStores } from "./test/TestStores.ts"

const TestLive = WorkflowStore.layer.pipe(Layer.provideMerge(TestStores))
const definition: WorkflowDefinitionInput = {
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
}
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
    yield* store.reserve(run, definition)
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

const id = (n: number) => WorkflowRunId.make(`manual:${n}`)
const step = (runId: WorkflowRunId, iteration: number) => ({
  runId,
  stepId: "review",
  iteration
})

it.effect(
  "pages every run newest first with its steps, going on with a run that fills a page",
  () =>
    Effect.gen(function* () {
      const store = yield* WorkflowStore
      const run = yield* context
      for (let n = 1; n <= 102; n++) yield* store.reserve({ ...run, runId: id(n) }, definition)
      const { startStep, endStep } = store.projection
      // More than a page of text: 60 answers of the longest there are.
      for (let iteration = 0; iteration < 60; iteration++) {
        yield* startStep(step(id(101), iteration), "agent")
        yield* endStep(step(id(101), iteration), {
          ended: "completed",
          decisions: [],
          lastMessage: "x".repeat(20_000)
        })
      }
      yield* startStep(step(id(1), 0), "agent")

      const pages = []
      let after: WorkflowRunPageCursor | null = null
      do {
        const page: Effect.Success<ReturnType<typeof store.list>> = yield* store.list(after)
        pages.push(page)
        after = page.next
      } while (after !== null)
      assert.deepStrictEqual(
        pages.map(({ runs }) => [
          runs.length,
          runs[0]?.run.runId,
          runs.at(-1)?.run.runId,
          JSON.stringify(runs).length < 1_010_000
        ]),
        [
          [2, id(102), id(101), true],
          [100, id(101), id(2), true],
          [1, id(1), id(1), true]
        ]
      )
      const steps = pages.flatMap(({ runs }) => runs.flatMap((found) => found.steps))
      assert.deepStrictEqual(
        steps.map(({ runId, iteration }) => [runId, iteration]),
        [...Array.from({ length: 60 }, (_, iteration) => [id(101), iteration]), [id(1), 0]]
      )
      // Each page says where the feed was, so that a client follows on from it.
      const { cursor } = pages[0]!
      assert.deepStrictEqual(
        Option.getOrUndefined(yield* store.updates(cursor).pipe(Stream.runHead)),
        { cursor, change: { type: "caught_up" } }
      )
      const answered = yield* store.answer(id(1))
      assert.deepStrictEqual([answered.run.currentStep, answered.cursor], [step(id(1), 0), cursor])
    }).pipe(Effect.provide(TestLive))
)
