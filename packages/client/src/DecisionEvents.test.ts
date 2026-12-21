import { type Entry, EntryId, maxTextLength, StoreError, WorkstreamId } from "@kunkodo/protocol"
import { expect, it, vi } from "vitest"
import { decisionEvents, type DecisionEventManager } from "./DecisionEvents.ts"
import { reviewSubmission } from "./DecisionWrites.ts"
import { summary } from "./test/FakeManager.ts"
import { sessionId, userId } from "./test/Updates.ts"

const workstreamId = WorkstreamId.make("01960000-1111-7111-8111-111111111101")
const decision: Entry = {
  id: EntryId.make("01960000-1111-7111-8111-111111111102"),
  workstreamId,
  session: { id: sessionId, turn: 1 },
  author: { type: "agent", name: "Codex" },
  createdAt: 1,
  body: {
    type: "decision",
    choice: "Use the shared fold",
    rationale: "One set of rules",
    optionsRejected: "",
    authority: "own-call",
    needsReview: true,
    supersedes: [],
    links: []
  }
}
const writeKey = "dispute"
const submission = reviewSubmission({
  workstreamId,
  idempotencyKey: writeKey,
  verdict: "dispute",
  targets: [decision.id],
  text: "Evidence needed"
})
const review: Entry = {
  id: EntryId.make("01960000-1111-7111-8111-111111111103"),
  workstreamId,
  author: { type: "person", name: "Engineer" },
  createdAt: 2,
  body: submission.input.entry
}

function manager() {
  return {
    getSession: vi.fn<DecisionEventManager["getSession"]>().mockResolvedValue(summary),
    sendEvent: vi
      .fn<DecisionEventManager["sendEvent"]>()
      .mockResolvedValue({ messageId: userId, cursor: 1 })
  }
}

it("deduplicates delivery while an event is pending and after it confirms", async () => {
  const rpc = manager()
  const delivery = decisionEvents(rpc, () => decision)
  delivery.notify(submission, review)
  delivery.notify(submission, review)
  await vi.waitFor(() =>
    expect(delivery.state.getSnapshot()).toMatchObject([{ status: "confirmed" }])
  )
  delivery.notify(submission, review)
  expect(rpc.getSession).toHaveBeenCalledTimes(1)
  expect(rpc.sendEvent).toHaveBeenCalledTimes(1)
})

it("keeps a lost delivery unconfirmed when an exact retry fails", async () => {
  const rpc = manager()
  const refusal = new StoreError({ message: "Store unavailable" })
  rpc.sendEvent.mockRejectedValueOnce(new Error("Lost reply")).mockRejectedValueOnce(refusal)
  const delivery = decisionEvents(rpc, () => decision)
  delivery.notify(submission, review)
  await vi.waitFor(() =>
    expect(delivery.state.getSnapshot()).toMatchObject([{ status: "sent-but-unconfirmed" }])
  )
  expect(await delivery.retry(writeKey, decision.id)).toMatchObject({
    status: "sent-but-unconfirmed",
    cause: refusal
  })
  expect(rpc.sendEvent.mock.calls).toEqual([
    rpc.sendEvent.mock.calls[0],
    rpc.sendEvent.mock.calls[0]
  ])
})

it.each([
  { what: "missing", target: undefined },
  {
    what: "from another workstream",
    target: { ...decision, workstreamId: WorkstreamId.make("01960000-1111-7111-8111-111111111104") }
  }
])("skips delivery when the decision is $what", ({ target }) => {
  const rpc = manager()
  const delivery = decisionEvents(rpc, () => target)
  delivery.notify(submission, review)
  expect(delivery.state.getSnapshot()).toMatchObject([
    { status: "skipped", reason: "decision-unavailable" }
  ])
  expect(rpc.getSession).not.toHaveBeenCalled()
  expect(rpc.sendEvent).not.toHaveBeenCalled()
})

it("fails a client-side encode error before attempting SendEvent", async () => {
  const rpc = manager()
  const delivery = decisionEvents(rpc, () => decision)
  delivery.notify(submission, {
    ...review,
    body: {
      type: "review",
      verdict: "dispute",
      targets: [decision.id],
      text: "a".repeat(maxTextLength + 1)
    }
  })
  await vi.waitFor(() =>
    expect(delivery.state.getSnapshot()).toMatchObject([
      { status: "failed", cause: { _tag: "SchemaError" } }
    ])
  )
  expect(rpc.sendEvent).not.toHaveBeenCalled()
})

it("dismisses a failed event only, and never delivers it again for that write", async () => {
  const rpc = manager()
  rpc.sendEvent.mockRejectedValue(new StoreError({ message: "locked" }))
  const delivery = decisionEvents(rpc, () => decision)
  delivery.notify(submission, review)
  await vi.waitFor(() => expect(delivery.state.getSnapshot()).toMatchObject([{ status: "failed" }]))
  delivery.dismiss(writeKey, decision.id)
  expect(delivery.state.getSnapshot()).toEqual([])
  delivery.notify(submission, review)
  expect(delivery.state.getSnapshot()).toEqual([])
  expect(delivery.retry(writeKey, decision.id)).toBeUndefined()
  expect(rpc.sendEvent).toHaveBeenCalledTimes(1)
})

it("keeps a delivered event when asked to dismiss it", async () => {
  const delivery = decisionEvents(manager(), () => decision)
  delivery.notify(submission, review)
  await vi.waitFor(() =>
    expect(delivery.state.getSnapshot()).toMatchObject([{ status: "confirmed" }])
  )
  delivery.dismiss(writeKey, decision.id)
  expect(delivery.state.getSnapshot()).toMatchObject([{ status: "confirmed" }])
})
