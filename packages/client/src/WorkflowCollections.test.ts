import { assert, describe, it } from "@effect/vitest"
import {
  EntryId,
  SessionId,
  WorkflowId,
  WorkstreamId,
  type EntryBody,
  type WorkflowRunChange
} from "@kunkodo/protocol"
import { Effect, Stream } from "effect"
import { TestClock } from "effect/testing"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { coordinatorLog, fakeCoordinator } from "./test/FakeCoordinator.ts"
import { fakeManager, until } from "./test/FakeManager.ts"
import {
  enablement,
  enablementId,
  run,
  runId,
  step,
  workflowId,
  workflowStore,
  workstreamId
} from "./test/FakeWorkflows.ts"
import { isUnderWay, offeredVersion } from "./WorkflowCollections.ts"
import { workflowLibrary } from "./WorkstreamCollections.ts"

const collectGarbage = (() => {
  setFlagsFromString("--expose-gc")
  return runInNewContext("gc") as () => void
})()

const settling = Effect.forEach(Array(50), () => Effect.yieldNow, { discard: true })
/** Lets the feed's waits between its attempts pass. */
const retrying = Effect.fnUntraced(function* (done: () => boolean) {
  for (let n = 0; n < 1000 && !done(); n++) {
    yield* settling
    yield* TestClock.adjust(250)
  }
  assert.isTrue(done())
})

const following = Effect.fn("following")(function* (
  store: ReturnType<typeof workflowStore>,
  handlers: Parameters<typeof fakeManager>[0] = {}
) {
  const { client } = yield* fakeManager({ ...store.handlers, ...handlers })
  const { workflows } = client
  workflows.start()
  yield* until(() => workflows.runState.getSnapshot().status === "live")
  yield* until(() => workflows.enablementState.getSnapshot().status === "live")
  return workflows
})

describe("the feed of runs and enablements", () => {
  it.effect("folds each run with its steps, and an enablement as it changes", () =>
    Effect.gen(function* () {
      const store = workflowStore()
      const workflows = yield* following(store)
      const looped = step(1, 1, { endedAt: 9, state: "completed" })
      const status = {
        runId: runId(1),
        state: "completed",
        currentStep: null,
        endedAt: 10,
        reason: null
      } as const
      const cursor = store.publish(
        { type: "enablement", enablement: enablement(1, { syncing: true }) },
        { type: "run", run: run(1) },
        { type: "step", step: step(1, 0) },
        // Of a later Agent Manager: skipped, and the feed goes on.
        { type: "unknown", raw: { type: "gate" } },
        { type: "step", step: step(1, 1) },
        { type: "enablement", enablement: enablement(1) },
        { type: "step", step: looped },
        { type: "run_status", status }
      )
      yield* until(() => workflows.runState.getSnapshot().position?.cursor === cursor)
      yield* until(() => workflows.enablementState.getSnapshot().position?.cursor === cursor)
      assert.deepStrictEqual(workflows.runs.base.get(runId(1)), {
        ...run(1),
        ...status,
        steps: [step(1, 0), looped],
        cursor
      })
      assert.deepStrictEqual(workflows.enablements.base.get(enablementId(1)), {
        ...enablement(1),
        cursor: 6
      })
    })
  )

  it.effect("resumes from its position, and reads everything again once that is gone", () =>
    Effect.gen(function* () {
      const store = workflowStore({ stepsPerPage: 2 })
      store.publish(
        { type: "run", run: run(1) },
        { type: "run", run: run(2) },
        ...[0, 1, 2].map((n): WorkflowRunChange => ({ type: "step", step: step(2, n) }))
      )
      const { client } = yield* fakeManager(store.handlers)
      const { runs, runState } = client.workflows
      const live = (cursor: number) =>
        until(() => {
          const { status, position } = runState.getSnapshot()
          return status === "live" && position?.cursor === cursor
        })
      runs.startSyncImmediate()
      yield* live(5)
      // The newest run takes two pages, and its steps are one list again.
      assert.deepStrictEqual(store.asked, ["runs", "runs", "runs", 5])
      assert.deepStrictEqual(
        runs.base.get(runId(2))?.steps.map(({ iteration }) => iteration),
        [0, 1, 2]
      )

      // Within what the Agent Manager keeps, only the changes since are read.
      yield* store.disconnect()
      yield* until(() => runState.getSnapshot().status === "retrying")
      store.publish({ type: "step", step: step(1, 0) })
      yield* TestClock.adjust(250)
      yield* live(6)
      assert.deepStrictEqual(store.asked.slice(4), [5])
      assert.lengthOf(runs.base.get(runId(1))!.steps, 1)

      // A new sync run resumes from the checkpoint kept with the rows, as the
      // desktop's cache does, and folds onto them.
      yield* Effect.tryPromise(() => runs.reload())
      store.publish({ type: "step", step: step(1, 0, { endedAt: 7 }) })
      yield* live(7)
      assert.deepStrictEqual(store.asked.slice(5), [6])
      assert.strictEqual(runs.base.get(runId(1))?.steps[0]?.endedAt, 7)

      yield* store.disconnect()
      yield* until(() => runState.getSnapshot().status === "retrying")
      store.publish({ type: "run", run: run(3) })
      store.trim()
      // A reset ends the attempt, and the next one reads the pages.
      yield* retrying(() => runState.getSnapshot().status === "live")
      yield* live(8)
      assert.deepStrictEqual(store.asked.slice(6), [7, "runs", "runs", "runs", "runs", 8])
      assert.sameMembers([...runs.keys()], [runId(1), runId(2), runId(3)])
      assert.lengthOf(runs.base.get(runId(2))!.steps, 3)

      // Another database, whose feed is by now as long: its rows alone are kept.
      yield* store.disconnect()
      yield* until(() => runState.getSnapshot().status === "retrying")
      store.replace()
      for (let n = 0; n < 9; n++) store.publish({ type: "run", run: run(9, { createdAt: n }) })
      yield* retrying(() => runState.getSnapshot().status === "live")
      yield* live(9)
      assert.deepStrictEqual([...runs.keys()], [runId(9)])
    })
  )

  it.effect("gives out its pages only once they are of one moment", () =>
    Effect.gen(function* () {
      const store = workflowStore({ stepsPerPage: 1 })
      const done = step(1, 1, { state: "completed", endedAt: 5 })
      store.publish(
        { type: "run", run: run(1) },
        { type: "step", step: step(1, 0) },
        { type: "step", step: step(1, 1) }
      )
      let pages = 0
      const { client } = yield* fakeManager({
        ...store.handlers,
        // Each change on its own, as when they are far apart.
        WorkflowRunUpdates: (input) =>
          store.handlers.WorkflowRunUpdates(input).pipe(
            Stream.tap(() => settling),
            Stream.rechunk(1)
          ),
        ListWorkflowRuns: (input) => {
          // The second step ends between the run's first page and its own.
          if (++pages === 2)
            store.publish(
              { type: "step", step: step(1, 1, { state: "confirming" }) },
              { type: "step", step: done }
            )
          return store.handlers.ListWorkflowRuns(input)
        }
      })
      const { runs, runState } = client.workflows
      // The state is published after each commit.
      const seen: Array<[string, unknown]> = []
      runState.subscribe(() => {
        const { status } = runState.getSnapshot()
        const state = runs.base.get(runId(1))?.steps[1]?.state
        if (state !== undefined && status !== "stopped") seen.push([status, state])
      })
      runs.startSyncImmediate()
      yield* until(() => runState.getSnapshot().status === "live")
      assert.strictEqual(pages, 2)
      assert.deepStrictEqual(seen, [["live", "completed"]])
      assert.deepStrictEqual(runs.base.get(runId(1))?.steps, [step(1, 0), done])
    })
  )

  it.effect("lets go of what it read before each reset", () =>
    Effect.gen(function* () {
      const store = workflowStore()
      store.publish({ type: "run", run: run(1) })
      const resets = 11
      let followed = 0
      const read: Array<WeakRef<object>> = []
      const { client } = yield* fakeManager({
        ...store.handlers,
        ListWorkflowRuns: () => {
          const steps = [step(1, 0)]
          read.push(new WeakRef(steps))
          return Effect.succeed({
            runs: [{ run: run(1), steps }],
            position: store.position(),
            next: null
          })
        },
        WorkflowRunUpdates: () =>
          Stream.concat(
            Stream.succeed({
              cursor: 1,
              change: { type: ++followed > resets ? "caught_up" : "reset" }
            } as const),
            Stream.never
          )
      })
      const { runs, runState } = client.workflows
      runs.startSyncImmediate()
      yield* retrying(() => runState.getSnapshot().status === "live")
      assert.lengthOf(read, resets + 1)
      // A weak reference holds until its own task ends.
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)))
      collectGarbage()
      assert.isAtMost(read.filter((steps) => steps.deref() !== undefined).length, 2)
      assert.lengthOf(runs.base.get(runId(1))!.steps, 1)
    })
  )

  it.effect("reads the runs again when a change names one it does not hold", () =>
    Effect.gen(function* () {
      const store = workflowStore()
      let hidden = true
      const { client } = yield* fakeManager({
        ...store.handlers,
        ListWorkflowRuns: (input) =>
          store.handlers
            .ListWorkflowRuns(input)
            .pipe(Effect.map((page) => (hidden ? { ...page, runs: [] } : page)))
      })
      store.publish({ type: "run", run: run(1) })
      const { runs, runState } = client.workflows
      runs.startSyncImmediate()
      yield* until(() => runState.getSnapshot().status === "live")
      hidden = false
      store.publish({ type: "step", step: step(1, 0) })
      yield* until(() => runState.getSnapshot().status === "retrying")
      yield* TestClock.adjust(250)
      yield* until(() => runState.getSnapshot().status === "live")
      assert.lengthOf(runs.base.get(runId(1))!.steps, 1)
    })
  )
})

const ids = (rows: ReadonlyArray<{ readonly runId: string }>) => rows.map((row) => row.runId)

it.effect("finds runs by workstream, workflow and session, and tells their end by its time", () =>
  Effect.gen(function* () {
    const store = workflowStore()
    const elsewhere = WorkstreamId.make("01960000-1111-7111-8111-111111111102")
    const other = WorkflowId.make("01960000-1111-7111-8111-111111111103")
    store.publish(
      { type: "run", run: run(1, { createdAt: 5 }) },
      { type: "run", run: run(2, { createdAt: 7, workflowId: other }) },
      { type: "run", run: run(3, { createdAt: 6, workstreamId: elsewhere }) }
    )
    const workflows = yield* following(store)
    assert.deepStrictEqual(ids(workflows.runsForWorkstream(workstreamId)), [runId(2), runId(1)])
    assert.deepStrictEqual(ids(workflows.runsForWorkflow(workflowId)), [runId(3), runId(1)])

    const origin = { runId: runId(1), stepId: "review", iteration: 2 }
    assert.deepStrictEqual(workflows.runForSession({ workflow: origin }), {
      origin,
      run: workflows.runs.base.get(runId(1))
    })
    // A run the feed does not have yet is still named by its session.
    const unread = { ...origin, runId: runId(8) }
    assert.deepStrictEqual(workflows.runForSession({ workflow: unread }), {
      origin: unread,
      run: undefined
    })
    assert.isUndefined(workflows.runForSession({}))

    assert.isTrue(isUnderWay(run(1, { state: "cancelling" })))
    assert.isTrue(isUnderWay(step(1, 0, { state: { type: "unknown", raw: "paused" } as never })))
    assert.isFalse(isUnderWay(run(1, { state: "confirming", endedAt: 1 })))
  })
)

const sessionId = SessionId.make("01960000-1111-7111-8111-111111111104")
const workflowVersion = (version: number, name = "Review decisions") =>
  ({
    type: "workflow_version",
    workflow: { id: workflowId, name, latestVersion: version, createdAt: 1, updatedAt: version },
    version: {
      workflowId,
      version,
      author: { type: "agent", name: "Codex" },
      session: { id: sessionId, turn: version },
      createdAt: version,
      body: { type: "data", definition: { name, trigger: { type: "manual" }, steps: [] } }
    }
  }) as const

const pointer = (n: number, id = runId(1)): EntryBody => ({
  type: "workflow_pointer",
  workflow: { id: workflowId, name: "Check decisions", version: 1 },
  run: { managerId: "store" as never, runId: id, stepId: "note", iteration: n },
  action: { type: "closed" },
  link: { kind: "issue", target: `https://github.com/example/project/issues/${n}` }
})
const entry = (n: number, body: EntryBody) => ({
  id: EntryId.make(`01960000-1111-7111-8111-${String(n).padStart(12, "0")}`),
  workstreamId,
  createdAt: n,
  author: { type: "workflow", name: "Check decisions" } as const,
  body
})

it.effect("keeps the library with every version, and a run's outside writes", () =>
  Effect.gen(function* () {
    const log = coordinatorLog()
    log.append(workflowVersion(1))
    log.append(workflowVersion(2, "Check decisions"))
    log.append({ type: "entry", entry: entry(1, pointer(1)) })
    log.append({ type: "entry", entry: entry(2, pointer(2, runId(2))) })
    const cursor = log.append({ type: "entry", entry: entry(3, pointer(3)) })
    const client = yield* fakeCoordinator(log)
    client.start()
    yield* until(() => client.workflowVersionState.getSnapshot().position?.last.cursor === cursor)
    yield* until(() => client.entryState.getSnapshot().position?.last.cursor === cursor)

    const [found, ...others] = workflowLibrary(client.workflowVersions.base.values())
    assert.isEmpty(others)
    assert.deepStrictEqual(found?.workflow, workflowVersion(2, "Check decisions").workflow)
    assert.deepStrictEqual(
      found?.versions.map(({ version }) => version),
      [2, 1]
    )
    // A run keeps to the version it was started at.
    assert.deepStrictEqual(
      client.workflowVersion(workflowId, 1)?.body,
      workflowVersion(1).version.body
    )
    assert.deepStrictEqual(
      client.pointersForRun(runId(1)).map(({ body }) => body.run.iteration),
      [1, 3]
    )
  })
)

it("offers a newer version only once the library and the enablements have both caught up", () => {
  const versions = [1, 2, 3].map((n) => ({
    ...workflowVersion(n).version,
    workflow: workflowVersion(n).workflow,
    cursor: n
  }))
  const live = { library: "live", enablements: "live" } as const
  const offer = (
    fields: Parameters<typeof enablement>[1] = {},
    feeds: Parameters<typeof offeredVersion>[2] = live
  ) => offeredVersion(enablement(1, fields), versions, feeds)?.version

  assert.strictEqual(offer(), 3)
  assert.strictEqual(offer({ declinedVersion: 2 }), 3)
  assert.isUndefined(offer({ declinedVersion: 3 }))
  assert.isUndefined(offer({ version: 3 }))
  // The library can be behind what was enabled.
  assert.isUndefined(offer({ version: 4 }))
  assert.isUndefined(offer({ enabled: false }))
  assert.isUndefined(offer({ workflowId: WorkflowId.make(sessionId) }))
  assert.isUndefined(offer({}, { ...live, library: "connecting" }))
  assert.isUndefined(offer({}, { ...live, enablements: "retrying" }))
})
