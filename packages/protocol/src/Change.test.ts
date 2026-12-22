import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRoundTrip } from "./test/SchemaAssertions.ts"
import { ChangeEnvelope } from "./Change.ts"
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
import { unknownType } from "./Extensible.ts"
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
  subscriber: { type: "session", sessionId },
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

const workflowId = WorkflowId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0f")
const workflowEvent = {
  type: "workflow_event",
  record: {
    ...record,
    subscriber: {
      type: "workflow",
      managerId: ManagerId.make("0f".repeat(16)),
      enablementId: EnablementId.make("01a27717-87aa-7a31-8c05-93a41f6f2f0e"),
      workflowId,
      version: 1
    }
  }
} as const
const workflowVersion = {
  type: "workflow_version",
  workflow: { id: workflowId, name: "Answer", latestVersion: 1, createdAt: 1, updatedAt: 1 },
  version: {
    workflowId,
    version: 1,
    author: { type: "agent", name: "Codex" },
    session: { id: sessionId, turn: 2, unvouchedEvent: true },
    createdAt: 1,
    body: {
      type: "data",
      definition: { name: "Answer", trigger: { type: "manual" }, steps: [] }
    }
  }
} as const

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
  it.effect(
    "carries a workflow's versions, also of a kind of a later version, and its events",
    () =>
      Effect.gen(function* () {
        for (const change of [
          workflowEvent,
          workflowVersion,
          {
            ...workflowVersion,
            version: {
              ...workflowVersion.version,
              body: { type: "unknown", raw: { type: "code", module: "x.ts" } }
            }
          }
        ] as const) {
          yield* assertRoundTrip(ChangeEnvelope, { cursor: 1, timestamp: 1, change })
        }
      })
  )

  // The types a client from before workflows knows. It fails on one of them
  // that it cannot read, for good: its feed would end at that cursor.
  it.effect("sends what workflows add as types an older client skips", () =>
    Effect.gen(function* () {
      const skipped = Schema.toCodecJson(
        unknownType([
          "workstream",
          "entry",
          "session_attached",
          "session_detached",
          "subscription",
          "event",
          "forge_item"
        ])
      )
      const encode = Schema.encodeEffect(Schema.toCodecJson(ChangeEnvelope))
      for (const change of [workflowEvent, workflowVersion]) {
        const sent = (yield* encode({ cursor: 1, timestamp: 1, change })) as { change: unknown }
        const read = yield* Schema.decodeUnknownEffect(skipped)(sent.change)
        assert.strictEqual(read.type, "unknown")
      }
    })
  )
})
