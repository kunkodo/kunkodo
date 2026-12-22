import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { forgeItemRefOf } from "./Forge.ts"
import {
  EnablementId,
  EntryId,
  EventId,
  ManagerId,
  SessionId,
  SubscriptionId,
  WorkflowId,
  WorkstreamId
} from "./Ids.ts"
import {
  DeliveryOutcome,
  EventRecord,
  Subscription,
  SubscriptionTargetInput,
  WorkflowDeliveryOutcome
} from "./Subscription.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const decisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const sessionId = SessionId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0b")
const subscriptionId = SubscriptionId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0c")
const eventId = EventId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0d")
const engineer = { type: "person", name: "Ada" } as const
const item = forgeItemRefOf("https://gitea.test/a/b/pulls/2")!

const subscription: Subscription = {
  id: subscriptionId,
  subscriber: { type: "session", sessionId },
  target: { type: "decision", workstreamId, decisionId },
  createdBy: { type: "agent", name: "Claude" },
  createdAt: 1
}

const record: EventRecord = {
  id: eventId,
  subscriber: { type: "session", sessionId },
  subscriptionId,
  sourceEntryId: decisionId,
  event: {
    type: "decision_disputed",
    workstreamId,
    decisionId,
    author: engineer,
    reason: ""
  },
  createdAt: 2,
  delivery: { type: "pending" }
}

const workflow = {
  type: "workflow",
  managerId: ManagerId.make("0f".repeat(16)),
  enablementId: EnablementId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0e"),
  workflowId: WorkflowId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0f"),
  version: 2
} as const

const encodeRecord = Schema.encodeEffect(Schema.toCodecJson(EventRecord))

describe("Subscriptions and events", () => {
  it.effect("round-trip a subscription, live and ended, and an event in each delivery", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(Subscription, subscription)
      yield* assertRoundTrip(Subscription, {
        ...subscription,
        target: { type: "forge_item", workstreamId, item },
        createdBy: engineer,
        ended: { at: 3, reason: "session_closed" }
      })
      for (const delivery of [
        { type: "pending" },
        { type: "delivered", at: 3 },
        { type: "undelivered", at: 3, reason: "session_closed" },
        { type: "dismissed", at: 4, by: engineer }
      ] as const) {
        yield* assertRoundTrip(EventRecord, { ...record, delivery })
      }
    })
  )

  it.effect("round-trip an enabled workflow that follows a workstream, and its event", () =>
    Effect.gen(function* () {
      const target = { type: "workstream", workstreamId, kinds: ["decision_disputed"] } as const
      yield* assertRoundTrip(Subscription, {
        ...subscription,
        subscriber: workflow,
        target,
        createdBy: engineer
      })
      for (const reason of ["workflow_disabled", "workflow_moved"] as const) {
        yield* assertRoundTrip(Subscription, {
          ...subscription,
          subscriber: workflow,
          target,
          ended: { at: 3, reason }
        })
      }
      yield* assertRoundTrip(EventRecord, { ...record, subscriber: workflow })
      assert.notProperty(yield* encodeRecord({ ...record, subscriber: workflow }), "sessionId")
      for (const reason of ["workflow_disabled", "workflow_moved", "own_write"] as const) {
        yield* assertRoundTrip(WorkflowDeliveryOutcome, { type: "undelivered", reason })
      }
      yield* assertRejected(WorkflowDeliveryOutcome, {
        type: "undelivered",
        reason: "session_closed"
      })
    })
  )

  // The change log keeps the events recorded before workflows as they were
  // written, and an Agent Manager or a client from then still reads a
  // session's (agent-manager-core 0011).
  it.effect("name a session as records did before workflows, and read those", () =>
    Effect.gen(function* () {
      const { subscriber: _, ...rest } = record
      const before = { ...rest, sessionId }
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(EventRecord)(before), record)
      const written = yield* encodeRecord(record)
      assert.deepStrictEqual<unknown>(written, { ...before, subscriber: record.subscriber })
      yield* assertRejected(EventRecord, rest)
    })
  )

  // A newer Coordinator never breaks an older client (agent-manager-core 0011).
  it.effect("keep a subscriber, target, delivery and reason of a later version", () =>
    Effect.gen(function* () {
      const run = { type: "workflow_run", runId: "r" }
      const read = yield* Schema.decodeUnknownEffect(Subscription)({
        ...subscription,
        subscriber: run,
        target: { type: "organisation", workstreamId },
        ended: { at: 3, reason: "expired" }
      })
      assert.deepStrictEqual(read.subscriber, { type: "unknown", raw: run })
      assert.strictEqual(read.target.type, "unknown")
      yield* assertRoundTrip(Subscription, read)
      const later = yield* Schema.decodeUnknownEffect(EventRecord)({
        ...record,
        delivery: { type: "expired", at: 9 }
      })
      assert.strictEqual(later.delivery.type, "unknown")
      yield* assertRoundTrip(EventRecord, {
        ...record,
        delivery: { type: "undelivered", at: 3, reason: "machine_gone" }
      })
    })
  )

  it.effect("take a forge item by any of its addresses, and refuse anything else", () =>
    Effect.gen(function* () {
      const forge = (url: string) => ({ type: "forge_item", workstreamId, url }) as const
      yield* assertRoundTrip(SubscriptionTargetInput, forge("https://github.com/a/b/issues/3#x"))
      yield* assertRoundTrip(SubscriptionTargetInput, {
        type: "decision",
        workstreamId,
        decisionId
      })
      yield* assertRejected(SubscriptionTargetInput, forge("https://github.com/a/b"))
      yield* assertRejected(SubscriptionTargetInput, forge("docs/x.md"))
      yield* assertRejected(SubscriptionTargetInput, { type: "workstream", workstreamId })
      // What a client reports is closed.
      yield* assertRejected(DeliveryOutcome, { type: "undelivered", reason: "later" })
      yield* assertRejected(DeliveryOutcome, { type: "undelivered", reason: "workflow_disabled" })
      yield* assertRejected(DeliveryOutcome, { type: "dismissed" })
    })
  )
})
