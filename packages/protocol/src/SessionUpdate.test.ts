import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import { ContentBlock, ToolCallContent, ToolCallUpdate } from "./Content.ts"
import {
  MessageId,
  PermissionRequestId,
  PlanId,
  SessionId,
  ToolCallId,
  UserMessageId
} from "./Ids.ts"
import { Plan, SessionUpdate, SessionUpdateEnvelope, StopReason } from "./SessionUpdate.ts"

const requestId = PermissionRequestId.make("01a27717-87aa-78f6-b04f-0728457e899e")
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
  {
    sessionUpdate: "permission_request",
    request: {
      id: requestId,
      sessionId: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
      title: "Read?",
      subject: { type: "tool_call", toolCall: { toolCallId, kind: "read" } },
      options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }]
    }
  },
  {
    sessionUpdate: "permission_resolved",
    requestId,
    outcome: { outcome: "selected", optionId: "yes" }
  },
  { sessionUpdate: "permission_resolved", requestId, outcome: { outcome: "cancelled" } },
  { sessionUpdate: "config_option_update", config: { mode: "default" } },
  { sessionUpdate: "config_option_update", config: { model: "opus", mode: "plan" } },
  { sessionUpdate: "session_info_update", title: "Title" },
  {
    sessionUpdate: "session_info_update",
    closedAt: 0,
    checkout: { type: "shared", path: "/repo" }
  },
  { sessionUpdate: "state_update", state: "idle" },
  { sessionUpdate: "state_update", state: "waiting_for_input" },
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

  it.effect.each(StopReason.members[1].literals)("accepts idle with stop reason %s", (stopReason) =>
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

  it.effect("reserves unknown for the decoded wrapper, including on a second decode", () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeEffect(SessionUpdate)({ sessionUpdate: "new_kind" })
      yield* assertRejected(SessionUpdate, decoded)
      yield* assertRejected(SessionUpdate, { sessionUpdate: "unknown" })
      for (const sessionUpdate of ["unknown", "notice", "permission_request"]) {
        yield* assertEncodeRejected(SessionUpdate, {
          sessionUpdate: "unknown",
          raw: { sessionUpdate }
        })
      }
      for (const schema of [ContentBlock, ToolCallContent, Plan]) {
        const nested = yield* Schema.decodeEffect(schema)({ type: "future" })
        yield* assertRejected(schema, nested)
        yield* assertEncodeRejected(schema, { type: "unknown", raw: { type: "unknown" } })
      }
    })
  )

  it.effect("replays a batch with future kinds, nested variants and stop reasons intact", () =>
    Effect.gen(function* () {
      const block = { type: "video", data: [1, null, { url: "/a b" }] }
      const terminal = { type: "terminal", terminalId: "term_1" }
      const plan = { type: "graph", edges: [[1, 2]] }
      const wire = [
        { sessionUpdate: "state_update", state: "running" },
        {
          sessionUpdate: "tool_call_update",
          toolCallId,
          kind: "compile",
          status: "queued",
          content: [{ type: "content", content: block }, terminal]
        },
        { sessionUpdate: "plan_update", plan },
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId,
            entries: [{ priority: "urgent", status: "blocked", content: "Wait" }]
          }
        },
        { sessionUpdate: "state_update", state: "idle", stopReason: "budget" },
        // What a newer version pairs with its own values is not ours to judge.
        {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "timeout",
          error: { code: 1, message: "Timed out" }
        },
        { sessionUpdate: "state_update", state: "stopping", stopReason: "end_turn" },
        { sessionUpdate: "state_update", state: "running", stopReason: "paused_turn" },
        {
          sessionUpdate: "state_update",
          state: "failed",
          error: { code: 1, message: "Agent exited" }
        },
        { sessionUpdate: "notice", severity: "debug", title: "Done" }
      ].map((update, i) => ({ cursor: i + 1, timestamp: 123, update }))
      const codec = Schema.toCodecJson(Schema.Array(SessionUpdateEnvelope))
      const decoded = yield* Schema.decodeEffect(codec)(wire)
      assert.deepStrictEqual(decoded[1]?.update, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        kind: "compile",
        status: "queued",
        content: [
          { type: "content", content: { type: "unknown", raw: block } },
          { type: "unknown", raw: terminal }
        ]
      })
      assert.deepStrictEqual(decoded[2]?.update, {
        sessionUpdate: "plan_update",
        plan: { type: "unknown", raw: plan }
      })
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
        {
          sessionUpdate: "state_update",
          state: "idle",
          error: { code: 1, message: "no stop reason" }
        },
        { sessionUpdate: "permission_request" },
        { sessionUpdate: "permission_resolved", requestId },
        { sessionUpdate: "config_option_update", config: { model: "opus" } },
        { sessionUpdate: "session_info_update" },
        { sessionUpdate: "session_info_update", closedAt: -1 },
        { sessionUpdate: "user_message", messageId, content: [text] },
        { sessionUpdate: "agent_message_chunk", messageId, content: [text] },
        { sessionUpdate: "agent_thought_chunk", content: text },
        { sessionUpdate: "tool_call_update", status: "pending" },
        { sessionUpdate: "tool_call_update", toolCallId, status: 1 },
        { sessionUpdate: "tool_call_content_chunk", toolCallId, content: { type: "content" } },
        { sessionUpdate: "plan_update", plan: { type: "items", entries: [] } },
        { sessionUpdate: "usage_update", used: -1 },
        { sessionUpdate: "notice", severity: "info", title: "" }
      ]) {
        yield* assertRejected(SessionUpdate, update)
        yield* assertEncodeRejected(SessionUpdate, update)
      }
    })
  )

  it.effect("accepts paths with spaces but rejects missing URIs and invalid cursors", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(ContentBlock, { ...link, uri: "/a path/file name" })
      yield* assertRejected(ContentBlock, { type: "resource_link", name: "missing" })
      yield* assertRejected(ContentBlock, { ...link, uri: "" })
      for (const cursor of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        yield* assertRejected(SessionUpdateEnvelope, { cursor, timestamp: 123, update: updates[0] })
      }
    })
  )
})
