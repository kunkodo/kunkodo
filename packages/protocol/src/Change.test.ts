import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { assertRoundTrip } from "./test/SchemaAssertions.ts"
import { ChangeEnvelope } from "./Change.ts"
import { forgeItemRefOf } from "./Forge.ts"
import { EntryId, EventId, SessionId, SubscriptionId, WorkstreamId } from "./Ids.ts"
import type { EventRecord, Subscription } from "./Subscription.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const decisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const sessionId = SessionId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0b")
const subscriptionId = SubscriptionId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0c")
const item = forgeItemRefOf("https://gitea.test/a/b/pulls/2")!

const subscription: Subscription = {
  id: subscriptionId,
  subscriber: { type: "session", sessionId },
  target: { type: "decision", workstreamId, decisionId },
  createdBy: { type: "agent", name: "Claude" },
  createdAt: 1
}

const record: EventRecord = {
  id: EventId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0d"),
  sessionId,
  subscriptionId,
  event: {
    type: "decision_disputed",
    workstreamId,
    decisionId,
    author: { type: "person", name: "Ada" },
    reason: ""
  },
  createdAt: 2,
  delivery: { type: "pending" }
}

// Workstreams, entries and attachments are in `Workstream.test.ts`.
describe("The change log", () => {
  it.effect("carries subscriptions, events and forge items with their full state", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(ChangeEnvelope, {
        cursor: 1,
        timestamp: 1,
        change: { type: "subscription", subscription }
      })
      yield* assertRoundTrip(ChangeEnvelope, {
        cursor: 2,
        timestamp: 2,
        change: { type: "event", record }
      })
      yield* assertRoundTrip(ChangeEnvelope, {
        cursor: 3,
        timestamp: 3,
        change: {
          type: "forge_item",
          metadata: {
            item,
            title: "Events",
            state: "open",
            headSha: "abc1234",
            checks: "pending",
            fetchedAt: 3
          }
        }
      })
      // Read open: a state the forge adds later is kept.
      yield* assertRoundTrip(ChangeEnvelope, {
        cursor: 4,
        timestamp: 4,
        change: { type: "forge_item", metadata: { item, state: "draft", fetchedAt: 4 } }
      })
    })
  )
})
