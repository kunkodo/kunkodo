import { assert, it } from "@effect/vitest"
import { forgeItemRefOf, WorkflowId, WorkstreamId } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { TestStores } from "./test/TestStores.ts"

const workflow = WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493731")
const another = WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493732")
const workstreamId = WorkstreamId.make("01a29e15-8a35-7399-a92d-bd877c493733")
const pull = "https://github.com/example/project/pull/1"
const issue = "https://team.atlassian.net/browse/OPS-1"
const day = 24 * 60 * 60_000

/** The item's change to a state, as the Coordinator recorded it at that time. */
const changed = (url: string, createdAt: number, state: string, status?: string) => ({
  createdAt,
  event: {
    type: "forge_state_changed" as const,
    workstreamId,
    item: forgeItemRefOf(url)!,
    state,
    ...(status === undefined ? {} : { status }),
    author: { provider: "github", login: null, trust: "unvouched" } as const
  }
})

const layer = WorkflowEventOrigin.layer.pipe(Layer.provide(TestStores))

it.effect("takes a state for the workflow's own until the item is seen in another", () =>
  Effect.gen(function* () {
    const origin = yield* WorkflowEventOrigin
    const own = (...change: Parameters<typeof changed>) =>
      origin.ownWrite(changed(...change), workflow)
    yield* TestClock.adjust(100)
    yield* origin.recordStateWrite(workflow, "run:close", { itemUrl: pull, state: "closed" })
    // As often as it is told, however late, at either of its addresses.
    assert.isTrue(yield* own(pull, 100, "closed"))
    assert.isTrue(yield* own(pull, 100, "closed"))
    assert.isTrue(yield* own(pull.replace("/pull/", "/issues/"), day, "closed"))
    assert.isFalse(yield* origin.ownWrite(changed(pull, 100, "closed"), another))
    assert.isFalse(yield* own(pull.replace("/1", "/2"), 100, "closed"))
    // Closed and opened by others before the write, and told of only now.
    assert.isFalse(yield* own(pull, 98, "closed"))
    yield* origin.observe(changed(pull, 99, "open"))
    yield* origin.observe(changed(pull, day, "closed"))
    assert.isTrue(yield* own(pull, 2 * day, "closed"))

    yield* origin.observe(changed(pull, 3 * day, "open"))
    assert.isFalse(yield* own(pull, 3 * day, "open"))
    assert.isFalse(yield* own(pull, 4 * day, "closed"))
    // One from while it held, read again.
    assert.isTrue(yield* own(pull, 2 * day, "closed"))
  }).pipe(Effect.provide(layer))
)

it.effect("knows both of two writes when the first is told of after the second", () =>
  Effect.gen(function* () {
    const origin = yield* WorkflowEventOrigin
    const tell = Effect.fnUntraced(function* (createdAt: number, state: string) {
      const change = changed(pull, createdAt, state)
      yield* origin.observe(change)
      return yield* origin.ownWrite(change, workflow)
    })
    yield* origin.recordStateWrite(workflow, "run:close", { itemUrl: pull, state: "closed" })
    yield* TestClock.adjust(1000)
    yield* origin.recordStateWrite(workflow, "run:reopen", { itemUrl: pull, state: "open" })
    assert.isTrue(yield* tell(1500, "closed"))
    assert.isTrue(yield* tell(2000, "open"))
    // Closed again, which is no longer the first write's, and so opened again.
    assert.isFalse(yield* tell(3000, "closed"))
    assert.isFalse(yield* tell(4000, "open"))
  }).pipe(Effect.provide(layer))
)

it.effect("takes no more than a change to each state for writes that nothing was told of", () =>
  Effect.gen(function* () {
    const origin = yield* WorkflowEventOrigin
    for (const run of [1, 2]) {
      yield* TestClock.adjust(1000)
      yield* origin.recordStateWrite(workflow, `${run}:close`, { itemUrl: pull, state: "closed" })
      yield* TestClock.adjust(1000)
      yield* origin.recordStateWrite(workflow, `${run}:reopen`, { itemUrl: pull, state: "open" })
    }
    // The item was open before and after, so the Coordinator had nothing to
    // tell. The changes from here on are others', which nothing says of the
    // first two: they could be the writes', told late.
    const told: Array<boolean> = []
    for (const [index, state] of ["closed", "open", "closed", "open", "closed"].entries()) {
      const change = changed(pull, (index + 1) * day, state)
      yield* origin.observe(change)
      told.push(yield* origin.ownWrite(change, workflow))
    }
    assert.deepStrictEqual(told, [true, true, false, false, false])
  }).pipe(Effect.provide(layer))
)

it.effect("ends a receipt that a reading spoke against only once the write is given up", () =>
  Effect.gen(function* () {
    const origin = yield* WorkflowEventOrigin
    const own = (createdAt: number) => origin.ownWrite(changed(pull, createdAt, "closed"), workflow)
    yield* origin.recordStateWrite(workflow, "run:close", { itemUrl: pull, state: "closed" })
    yield* origin.giveUp("run:close")
    assert.isTrue(yield* own(day))
    yield* TestClock.adjust(1000)
    yield* origin.readUnmade("run:close")
    assert.isTrue(yield* own(day))
    yield* origin.giveUp("run:close")
    assert.isTrue(yield* own(999))
    assert.isFalse(yield* own(1000))
  }).pipe(Effect.provide(layer))
)

it.effect("tells a Jira issue's statuses apart, and forgets a write that was refused", () =>
  Effect.gen(function* () {
    const origin = yield* WorkflowEventOrigin
    const write = { itemUrl: issue, state: "open", status: "In Review" }
    yield* origin.recordStateWrite(workflow, "run:move", write)
    assert.isTrue(yield* origin.ownWrite(changed(issue, 1, "open", "In Review"), workflow))
    assert.isFalse(yield* origin.ownWrite(changed(issue, 1, "open", "Blocked"), workflow))
    yield* origin.observe(changed(issue, 2, "open", "Blocked"))
    assert.isFalse(yield* origin.ownWrite(changed(issue, 3, "open", "In Review"), workflow))

    yield* origin.recordStateWrite(workflow, "run:again", write)
    yield* origin.discardStateWrite("run:again")
    assert.isFalse(yield* origin.ownWrite(changed(issue, 3, "open", "In Review"), workflow))
  }).pipe(Effect.provide(layer))
)
