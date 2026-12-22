import { assert, describe, it } from "@effect/vitest"
import {
  StoreError,
  WorkflowRequestError,
  type WorkflowEnablement,
  type WorkflowRun,
  type WorkflowRunChange
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber } from "effect"
import { RpcClientError } from "effect/rpc"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"
import { FeedUnavailable } from "./Feed.ts"
import { fakeManager, type ManagerHandlers, until } from "./test/FakeManager.ts"
import {
  enablement,
  enablementId,
  projectId,
  run,
  runId,
  workflowId,
  workflowStore,
  workstreamId
} from "./test/FakeWorkflows.ts"
import {
  withPendingEnablement,
  type WorkflowAction,
  type WorkflowActionState
} from "./WorkflowActions.ts"

type Workflows = Effect.Success<ReturnType<typeof fakeManager>>["client"]["workflows"]
type Store = ReturnType<typeof workflowStore>

const lost = new RpcClientError.RpcClientError({
  reason: new Socket.SocketCloseError({ code: 1006 })
})
const enabling = { workflowId, version: 1, projectId, workstreamId }

const started = Effect.fn("started")(function* (
  store: Store,
  handlers: Partial<ManagerHandlers>,
  intercept?: Parameters<typeof fakeManager>[2]
) {
  const { client } = yield* fakeManager({ ...store.handlers, ...handlers }, undefined, intercept)
  const { workflows } = client
  workflows.start()
  yield* until(() => workflows.runState.getSnapshot().status === "live")
  yield* until(() => workflows.enablementState.getSnapshot().status === "live")
  return workflows
})

const acting = (act: () => Promise<WorkflowActionState>) =>
  Effect.forkChild(Effect.tryPromise(act), { startImmediately: true })
const states = (workflows: Workflows) =>
  workflows.actions.getSnapshot().map(({ type, status }) => [type, status])

interface Case {
  readonly type: WorkflowAction["type"]
  readonly method:
    | "EnableWorkflow"
    | "DisableWorkflow"
    | "ChooseWorkflowVersion"
    | "StartWorkflowRun"
    | "CancelWorkflowRun"
  readonly before: readonly WorkflowRunChange[]
  readonly act: (workflows: Workflows) => Promise<WorkflowActionState>
  /** The row as the action leaves it. */
  readonly after: { enablement: WorkflowEnablement } | { run: WorkflowRun }
}

const enabled = { type: "enablement", enablement: enablement(1) } as const
const running = { type: "run", run: run(1) } as const
const cases: readonly Case[] = [
  {
    type: "enable",
    method: "EnableWorkflow",
    // Enabled before, and disabled: another enablement than the new one.
    before: [{ type: "enablement", enablement: enablement(2, { enabled: false }) }],
    act: (workflows) => workflows.enable(enabling),
    after: { enablement: enablement(1) }
  },
  {
    type: "disable",
    method: "DisableWorkflow",
    before: [enabled],
    act: (workflows) => workflows.disable(enablementId(1)),
    after: { enablement: enablement(1, { enabled: false }) }
  },
  {
    type: "choose-version",
    method: "ChooseWorkflowVersion",
    before: [enabled],
    act: (workflows) =>
      workflows.chooseVersion({
        enablementId: enablementId(1),
        expectedVersion: 1,
        version: 2,
        accept: true
      }),
    after: { enablement: enablement(1, { version: 2 }) }
  },
  {
    type: "choose-version",
    method: "ChooseWorkflowVersion",
    before: [enabled],
    act: (workflows) =>
      workflows.chooseVersion({
        enablementId: enablementId(1),
        expectedVersion: 1,
        version: 2,
        accept: false
      }),
    after: { enablement: enablement(1, { declinedVersion: 2 }) }
  },
  {
    type: "start",
    method: "StartWorkflowRun",
    before: [enabled],
    act: (workflows) => workflows.startRun(enablementId(1)),
    after: { run: run(1) }
  },
  {
    type: "cancel",
    method: "CancelWorkflowRun",
    before: [enabled, running],
    act: (workflows) => workflows.cancelRun(runId(1)),
    after: { run: run(1, { state: "cancelled", endedAt: 5 }) }
  }
]

const prepared = (before: Case["before"]) => {
  const store = workflowStore()
  store.publish(...before)
  return { store, cursor: before.length + 1 }
}

for (const { type, method, before, act, after } of cases) {
  const declining =
    "enablement" in after && after.enablement.declinedVersion !== null ? " (decline)" : ""
  describe(`${type}${declining}`, () => {
    const change: WorkflowRunChange =
      "run" in after ? { type: "run", run: after.run } : { type: "enablement", ...after }
    it.effect("is sending until the feed has passed its receipt, then confirmed", () =>
      Effect.gen(function* () {
        const { store, cursor } = prepared(before)
        const reply = yield* Deferred.make<void>()
        const workflows = yield* started(store, {
          [method]: () => Effect.as(Deferred.await(reply), { ...after, cursor })
        })
        const action = yield* acting(() => act(workflows))
        assert.deepStrictEqual(states(workflows), [[type, "sending"]])
        yield* Deferred.succeed(reply, undefined)
        yield* awaitingFeed
        assert.deepStrictEqual(states(workflows), [[type, "sending"]])
        store.publish(change)
        const settled = yield* Fiber.join(action)
        assert.strictEqual(settled.status, "confirmed")
        assert.deepStrictEqual(settled.status === "confirmed" && settled.receipt, {
          ...after,
          cursor
        })
        assert.deepStrictEqual(workflows.actions.getSnapshot(), [settled])
        workflows.dismiss(settled.key)
        assert.isEmpty(workflows.actions.getSnapshot())
      })
    )

    it.effect("is unconfirmed when the feed stays behind its receipt, and settles later", () =>
      Effect.gen(function* () {
        const { store, cursor } = prepared(before)
        const workflows = yield* started(store, {
          [method]: () => Effect.succeed({ ...after, cursor })
        })
        const action = yield* acting(() => act(workflows))
        yield* awaitingFeed
        yield* TestClock.adjust("15 seconds")
        assert.strictEqual((yield* Fiber.join(action)).status, "sent-but-unconfirmed")
        assert.deepStrictEqual(states(workflows), [[type, "sent-but-unconfirmed"]])
        store.publish(change)
        yield* until(() => workflows.actions.getSnapshot()[0]?.status === "confirmed")
      })
    )

    it.effect("fails only when it is refused, and the next one is new", () =>
      Effect.gen(function* () {
        const { store, cursor } = prepared(before)
        const refusal = new WorkflowRequestError({ message: "No." })
        let calls = 0
        const workflows = yield* started(store, {
          [method]: () =>
            Effect.suspend(() => {
              if (++calls === 1) return Effect.fail(refusal)
              store.publish(change)
              return Effect.succeed({ ...after, cursor })
            })
        })
        const failed = yield* Effect.tryPromise(() => act(workflows))
        assert.deepStrictEqual(failed.status === "failed" && failed.cause, refusal)
        assert.deepStrictEqual(workflows.actions.getSnapshot(), [failed])
        const next = yield* Effect.tryPromise(() => act(workflows))
        assert.strictEqual(next.status, "confirmed")
        assert.notStrictEqual(next.key, failed.key)
        assert.deepStrictEqual(workflows.actions.getSnapshot(), [next])
      })
    )

    it.effect("retries what was submitted, under its key, when the reply was lost", () =>
      Effect.gen(function* () {
        const { store, cursor } = prepared(before)
        const sent: unknown[] = []
        const workflows = yield* started(
          store,
          {
            [method]: (input: unknown) =>
              Effect.sync(() => {
                sent.push(input)
                return { ...after, cursor }
              })
          },
          // The first is done, and its reply lost on the way back.
          (rpc) => ({
            [method]: (input: never) =>
              Effect.flatMap(rpc[method](input) as Effect.Effect<unknown>, (answer) =>
                sent.length === 1 ? Effect.fail(lost) : Effect.succeed(answer)
              )
          })
        )
        const unconfirmed = yield* Effect.tryPromise(() => act(workflows))
        assert.strictEqual(unconfirmed.status, "sent-but-unconfirmed")
        assert.deepStrictEqual(
          unconfirmed.status === "sent-but-unconfirmed" && unconfirmed.cause,
          lost
        )
        const retry = yield* Effect.forkChild(
          Effect.tryPromise(() => workflows.retry(unconfirmed.key)),
          { startImmediately: true }
        )
        yield* awaitingFeed
        store.publish(change)
        assert.strictEqual((yield* Fiber.join(retry))?.status, "confirmed")
        assert.lengthOf(sent, 2)
        assert.deepStrictEqual(sent[1], sent[0])
      })
    )

    it.effect("is unconfirmed after a store error, and the feed can settle it", () =>
      Effect.gen(function* () {
        const { store } = prepared(before)
        const workflows = yield* started(store, {
          [method]: () => Effect.fail(new StoreError({ message: "Disk." }))
        })
        const unconfirmed = yield* Effect.tryPromise(() => act(workflows))
        assert.strictEqual(unconfirmed.status, "sent-but-unconfirmed")
        const cursor = store.publish(change)
        yield* until(() => workflows.runState.getSnapshot().position?.cursor === cursor)
        yield* until(() => workflows.enablementState.getSnapshot().position?.cursor === cursor)
        // A run does not say which start it is of: only a retry can tell.
        assert.deepStrictEqual(states(workflows), [
          [type, type === "start" ? "sent-but-unconfirmed" : "confirmed"]
        ])
      })
    )
  })
}

/** Until an action's reply is in, and its wait for the feed runs. */
const awaitingFeed = TestClock.testClockWith((clock) =>
  until(() => clock.stateUnsafe().sleeps.some(([deadline]) => deadline === 15_000))
)

it.effect("never lets a late reply replace a newer choice", () =>
  Effect.gen(function* () {
    const store = workflowStore()
    store.publish(enabled)
    const late = yield* Deferred.make<void>()
    const workflows = yield* started(store, {
      ChooseWorkflowVersion: () =>
        Effect.andThen(
          Deferred.await(late),
          Effect.fail(new WorkflowRequestError({ message: "That workflow has been disabled." }))
        ),
      DisableWorkflow: () =>
        Effect.sync(() => {
          const row = enablement(1, { enabled: false })
          return {
            enablement: row,
            cursor: store.publish({ type: "enablement", enablement: row })
          }
        })
    })
    const accept = yield* acting(() =>
      workflows.chooseVersion({
        enablementId: enablementId(1),
        expectedVersion: 1,
        version: 2,
        accept: true
      })
    )
    const disabled = yield* Effect.tryPromise(() => workflows.disable(enablementId(1)))
    assert.strictEqual(disabled.status, "confirmed")
    yield* Deferred.succeed(late, undefined)
    // Who asked still hears how their own action went.
    assert.strictEqual((yield* Fiber.join(accept)).status, "failed")
    assert.deepStrictEqual(workflows.actions.getSnapshot(), [disabled])
  })
)

it.effect("starts one run for a double click, and another once the first is confirmed", () =>
  Effect.gen(function* () {
    const store = workflowStore()
    store.publish(enabled)
    const reply = yield* Deferred.make<void>()
    const keys: string[] = []
    const workflows = yield* started(store, {
      StartWorkflowRun: ({ idempotencyKey }) =>
        Effect.gen(function* () {
          keys.push(idempotencyKey)
          yield* Deferred.await(reply)
          const made = run(keys.length)
          return { run: made, cursor: store.publish({ type: "run", run: made }) }
        })
    })
    const first = yield* acting(() => workflows.startRun(enablementId(1)))
    const second = yield* acting(() => workflows.startRun(enablementId(1)))
    yield* Deferred.succeed(reply, undefined)
    assert.deepStrictEqual(yield* Fiber.join(second), yield* Fiber.join(first))
    assert.lengthOf(keys, 1)
    yield* Effect.tryPromise(() => workflows.startRun(enablementId(1)))
    assert.lengthOf(new Set(keys), 2)
    assert.strictEqual(workflows.runs.size, 2)
  })
)

it.effect("does not take a workflow enabled before for the one it asked to enable", () =>
  Effect.gen(function* () {
    const store = workflowStore()
    store.publish(enabled)
    const workflows = yield* started(store, {
      EnableWorkflow: () => Effect.fail(new StoreError({ message: "Disk." }))
    })
    const action = yield* Effect.tryPromise(() => workflows.enable(enabling))
    assert.strictEqual(action.status, "sent-but-unconfirmed")
    // The old one changes, and then ends as another takes its place.
    let cursor = store.publish({ type: "enablement", enablement: enablement(1, { syncing: true }) })
    yield* until(() => workflows.enablementState.getSnapshot().position?.cursor === cursor)
    assert.deepStrictEqual(states(workflows), [["enable", "sent-but-unconfirmed"]])
    cursor = store.publish(
      { type: "enablement", enablement: enablement(1, { enabled: false }) },
      { type: "enablement", enablement: enablement(2) }
    )
    yield* until(() => workflows.actions.getSnapshot()[0]?.status === "confirmed")
  })
)

it.effect("sends nothing without a live feed, and ends its wait when the feed stops", () =>
  Effect.gen(function* () {
    const store = workflowStore()
    store.publish(enabled)
    let calls = 0
    const { client } = yield* fakeManager({
      ...store.handlers,
      DisableWorkflow: () =>
        Effect.sync(() => {
          calls++
          return { enablement: enablement(1, { enabled: false }), cursor: 2 }
        })
    })
    const { workflows } = client
    const refused = yield* Effect.tryPromise(() => workflows.disable(enablementId(1))).pipe(
      Effect.flip
    )
    assert(refused.cause instanceof FeedUnavailable)
    assert.isEmpty(workflows.actions.getSnapshot())

    workflows.start()
    yield* until(() => workflows.enablementState.getSnapshot().status === "live")
    const waiting = yield* acting(() => workflows.disable(enablementId(1)))
    yield* awaitingFeed
    yield* Effect.tryPromise(() => workflows.cleanup())
    assert.strictEqual((yield* Fiber.join(waiting)).status, "sent-but-unconfirmed")
    assert.strictEqual(calls, 1)
  })
)

it("shows an enablement as asked for only while the reply is awaited", () => {
  const row = { ...enablement(1, { declinedVersion: 2 }), cursor: 1 }
  const choice = { enablementId: enablementId(1), expectedVersion: 1, version: 3 }
  const accept = { type: "choose-version", input: { ...choice, accept: true }, key: "a" } as const
  const disable = {
    type: "disable",
    input: { enablementId: enablementId(1) },
    key: "b"
  } as const
  const sending = { status: "sending" } as const
  assert.deepStrictEqual(withPendingEnablement(row, [{ ...accept, ...sending }]), {
    ...row,
    version: 3,
    declinedVersion: null
  })
  assert.deepStrictEqual(
    withPendingEnablement(row, [
      { ...accept, input: { ...choice, accept: false }, status: "sending" }
    ]),
    { ...row, declinedVersion: 3 }
  )
  assert.isFalse(withPendingEnablement(row, [{ ...disable, ...sending }]).enabled)
  // It may still run: it is not shown as disabled.
  assert.strictEqual(
    withPendingEnablement(row, [{ ...disable, status: "sent-but-unconfirmed" }]),
    row
  )
  const other = { ...enablement(2), cursor: 1 }
  assert.strictEqual(withPendingEnablement(other, [{ ...disable, ...sending }]), other)
})
