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
import { shownRun, WorkflowStore } from "./WorkflowStore.ts"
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
  trigger: { type: "manual", key: "start" }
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

it.effect("says a reader has caught up with the feed as it was, while changes keep coming", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const store = yield* WorkflowStore
    const add = (count: number) => sql`
      WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n < ${count})
      INSERT INTO workflow_run_updates (change) SELECT '{"type":"future"}' FROM rows
    `
    yield* add(150)
    // A whole page is written while the reader is on the one before.
    const seen = yield* store.updates(0).pipe(
      Stream.tap(({ cursor, change }) =>
        change.type === "unknown" && cursor % 100 === 0 ? Effect.asVoid(add(100)) : Effect.void
      ),
      Stream.take(601),
      Stream.runCollect
    )
    // Past the head it began at, 150, and once: what follows is live.
    assert.deepStrictEqual(
      seen.flatMap(({ cursor, change }, at) =>
        change.type === "unknown" ? [] : [[at, cursor, change.type]]
      ),
      [[200, 200, "caught_up"]]
    )
    assert.strictEqual(seen.at(-1)?.cursor, 600)
  }).pipe(Effect.provide(TestLive))
)

const id = (n: number) => WorkflowRunId.make(`manual:${n}`)
const step = (runId: WorkflowRunId, iteration: number) => ({
  runId,
  stepId: "review",
  iteration
})

const answer = (character: string, length: number) => ({
  ended: "completed" as const,
  decisions: [],
  lastMessage: character.repeat(Math.floor(length / character.length))
})
const maxPage = 1_000_000
const blank = {
  state: "running",
  currentStep: null,
  createdAt: 0,
  endedAt: null,
  reason: null
} as const
const ended = { type: "agent", state: "completed", sessionId: null, startedAt: 0, endedAt: 0 }

for (const [what, character] of [
  ["ASCII", "x"],
  ["supplementary characters", "😀"]
] as const)
  it.effect(`pages every run newest first with its steps, within a page's limit in ${what}`, () =>
    Effect.gen(function* () {
      const store = yield* WorkflowStore
      const run = yield* context
      for (let n = 1; n <= 102; n++) yield* store.reserve({ ...run, runId: id(n) }, definition)
      const { startStep, endStep } = store.projection
      // Of answers this long, 50 would fill a page to its last characters, with
      // no room for the JSON around them.
      const listed = [
        shownRun({ ...run, ...blank, runId: id(102), state: "starting" }),
        shownRun({ ...run, ...blank, runId: id(101), currentStep: step(id(101), 59) })
      ]
      const empty = { ...step(id(101), 10), ...ended, result: answer(character, 0) }
      const length =
        Math.floor((maxPage - JSON.stringify(listed).length) / 50) - JSON.stringify(empty).length
      for (let iteration = 0; iteration < 60; iteration++) {
        yield* startStep(step(id(101), iteration), "agent")
        yield* endStep(step(id(101), iteration), answer(character, length))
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
        pages.map(({ runs }) => [runs.length, runs[0]?.run.runId, runs.at(-1)?.run.runId]),
        [
          [2, id(102), id(101)],
          [100, id(101), id(2)],
          [1, id(1), id(1)]
        ]
      )
      // As they are sent, with the longest store id there is.
      const sent = pages.map(
        ({ runs, cursor, next }) =>
          JSON.stringify({ runs, position: { storeId: "s".repeat(100), cursor }, next }).length
      )
      assert.isAtMost(Math.max(...sent), maxPage)
      // The first has all that fits: the next answer would have passed it.
      assert.isAbove(sent[0]! + length, maxPage - 500)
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
