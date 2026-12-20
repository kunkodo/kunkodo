import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { forgeItemRefOf } from "./Forge.ts"
import { EntryId, EventId, SessionId, SubscriptionId, WorkstreamId } from "./Ids.ts"
import {
  DeliveryOutcome,
  EventRecord,
  Subscription,
  SubscriptionTargetInput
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
  sessionId,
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

  // A newer Coordinator never breaks an older client (agent-manager-core 0011).
  it.effect("keep a subscriber, target, delivery and reason of a later version", () =>
    Effect.gen(function* () {
      const run = { type: "workflow_run", runId: "r" }
      const read = yield* Schema.decodeUnknownEffect(Subscription)({
        ...subscription,
        subscriber: run,
        target: { type: "workstream", workstreamId },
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
      yield* assertRejected(DeliveryOutcome, { type: "dismissed" })
    })
  )
})
