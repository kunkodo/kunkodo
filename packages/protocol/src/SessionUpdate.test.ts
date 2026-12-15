import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import { MessageId, PlanId, ToolCallId, UserMessageId } from "./Ids.ts"
import {
  ContentBlock,
  SessionUpdate,
  SessionUpdateEnvelope,
  StopReason,
  ToolCallContent,
  ToolCallUpdate
} from "./SessionUpdate.ts"

const userId = UserMessageId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const messageId = MessageId.make("msg_1")
const toolCallId = ToolCallId.make("tool_1")
const planId = PlanId.make("plan_1")
const text: ContentBlock = { type: "text", text: "hello" }
const link: ContentBlock = {
  type: "resource_link",
  name: "file",
  uri: "file:///repo/file",
  mimeType: "text/plain"
}
const content: ToolCallContent = { type: "content", content: text }

const updates: ReadonlyArray<SessionUpdate> = [
  { sessionUpdate: "state_update", state: "running" },
  { sessionUpdate: "state_update", state: "requires_action" },
  {
    sessionUpdate: "state_update",
    state: "idle",
    stopReason: "error",
    error: { code: -32603, message: "Agent exited" }
  },
  { sessionUpdate: "user_message", messageId: userId, content: [text, link] },
  { sessionUpdate: "user_message", messageId: userId, content: null },
  { sessionUpdate: "agent_message_chunk", messageId, content: text },
  { sessionUpdate: "agent_thought_chunk", messageId, content: text },
  { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" },
  { sessionUpdate: "tool_call_content_chunk", toolCallId, content },
  {
    sessionUpdate: "plan_update",
    plan: {
      type: "items",
      planId,
      entries: [{ content: "Test", priority: "high", status: "in_progress" }]
    }
  },
  { sessionUpdate: "plan_update", plan: { type: "markdown", planId, content: "# Plan" } },
  { sessionUpdate: "usage_update", used: 10, size: 1000, cost: { currency: "USD", amount: 0.01 } },
  { sessionUpdate: "usage_update", cost: null },
  {
    sessionUpdate: "notice",
    severity: "warning",
    title: "Restarted",
    description: "Check your work"
  }
]

describe("Session updates", () => {
  it.effect.each(updates)("round-trips $sessionUpdate in its envelope %#", (update) =>
    assertRoundTrip(SessionUpdateEnvelope, { cursor: 1, timestamp: 123, update })
  )

  it.effect.each(StopReason.literals)("accepts idle with stop reason %s", (stopReason) =>
    assertRoundTrip(SessionUpdate, { sessionUpdate: "state_update", state: "idle", stopReason })
  )

  it.effect("keeps omission, clear and replacement distinct for every tool patch field", () =>
    Effect.gen(function* () {
      const replace: ToolCallUpdate = {
        toolCallId,
        name: "Read",
        title: "Read file",
        kind: "read",
        status: "completed",
        content: [content],
        locations: [{ path: "/repo/file", line: 1 }],
        rawInput: { file: "file" },
        rawOutput: ["hello"]
      }
      const clear: ToolCallUpdate = {
        toolCallId,
        name: null,
        title: null,
        kind: null,
        status: null,
        content: null,
        locations: null,
        rawInput: null,
        rawOutput: null
      }
      for (const patch of [{ toolCallId }, clear, replace, { toolCallId, content: [] }]) {
        yield* assertRoundTrip(SessionUpdate, { sessionUpdate: "tool_call_update", ...patch })
      }
      yield* assertRejected(ToolCallUpdate, { toolCallId, title: undefined })
    })
  )

  it.effect(
    "can skip a future variant in a batch and re-encode it without losing its payload",
    () =>
      Effect.gen(function* () {
        const future = { sessionUpdate: "future_update", payload: { items: [1, null] } }
        const wire = [
          { cursor: 1, timestamp: 123, update: future },
          { cursor: 2, timestamp: 123, update: { sessionUpdate: "state_update", state: "running" } }
        ]
        const codec = Schema.toCodecJson(Schema.Array(SessionUpdateEnvelope))
        const decoded = yield* Schema.decodeEffect(codec)(wire)
        assert.deepStrictEqual(decoded, [
          { cursor: 1, timestamp: 123, update: { sessionUpdate: "unknown", raw: future } },
          { cursor: 2, timestamp: 123, update: { sessionUpdate: "state_update", state: "running" } }
        ])
        assert.deepStrictEqual(yield* Schema.encodeEffect(codec)(decoded), wire)
      })
  )

  it.effect("rejects malformed known updates instead of treating them as unknown", () =>
    Effect.gen(function* () {
      for (const update of [
        {},
        { sessionUpdate: "" },
        { sessionUpdate: 1 },
        { sessionUpdate: "state_update", state: "running", stopReason: "end_turn" },
        {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          error: { code: 1, message: "unexpected" }
        },
        { sessionUpdate: "state_update", state: "idle" },
        { sessionUpdate: "state_update", state: "idle", stopReason: "other" },
        { sessionUpdate: "user_message", messageId, content: [text] },
        { sessionUpdate: "agent_message_chunk", messageId, content: [text] },
        { sessionUpdate: "agent_thought_chunk", content: text },
        { sessionUpdate: "tool_call_update", status: "pending" },
        { sessionUpdate: "tool_call_update", toolCallId, status: "done" },
        { sessionUpdate: "tool_call_content_chunk", toolCallId, content: text },
        { sessionUpdate: "plan_update", plan: { type: "items", entries: [] } },
        { sessionUpdate: "usage_update", used: -1 },
        { sessionUpdate: "notice", severity: "info", title: "" }
      ])
        yield* assertRejected(SessionUpdate, update)
    })
  )

  it.effect("rejects unsupported blocks, missing URIs and invalid sequence numbers", () =>
    Effect.gen(function* () {
      yield* assertRejected(ContentBlock, { type: "image", data: "..." })
      yield* assertRejected(ContentBlock, { type: "resource_link", name: "missing" })
      yield* assertRejected(ContentBlock, { ...link, uri: "no scheme" })
      for (const cursor of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        yield* assertRejected(SessionUpdateEnvelope, { cursor, timestamp: 123, update: updates[0] })
      }
    })
  )
})
