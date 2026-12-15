import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { SessionUpdate } from "@kunkodo/protocol"
import { Schema } from "effect"
import type { DriverUpdate } from "../AgentDriver.ts"
import { ClaudeMessages, resultEnd } from "./ClaudeMessages.ts"

function setup() {
  const updates: DriverUpdate[] = []
  const messages = new ClaudeMessages("/repo", (u) => {
    assert.ok(Schema.is(SessionUpdate)(u))
    updates.push(u)
  })
  const call = (
    name: string,
    input: Schema.JsonObject,
    output: Schema.JsonObject = {},
    failed = false
  ) => {
    messages.assistant({
      message: { id: "m", content: [{ type: "tool_use", id: "t", name, input }] }
    })
    messages.user({
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t",
            content: [{ type: "text", text: "result" }],
            is_error: failed
          }
        ]
      },
      tool_use_result: output
    })
  }
  return { updates, messages, call }
}

it("uses complete text when partials are absent and emits any missing suffix", () => {
  const { messages, updates } = setup()
  messages.assistant({ message: { id: "one", content: [{ type: "text", text: "full" }] } })
  messages.partial({ event: { type: "message_start", message: { id: "two" } } })
  messages.partial({
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "part" } }
  })
  messages.assistant({
    message: { id: "two", content: [{ type: "text", text: "partial" }, { type: "new_block" }] }
  })
  assert.deepStrictEqual(
    updates.map((u) => ("content" in u ? u.content : null)),
    ["full", "part", "ial"].map((text) => ({ type: "text", text }))
  )
})

it("represents successful writes and edits as diffs, never failed or staged edits", () => {
  const { call, updates } = setup()
  call("Write", { file_path: "a" }, { type: "create", filePath: "a" })
  call(
    "Edit",
    { file_path: "a" },
    {
      structuredPatch: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }
      ]
    }
  )
  call("Edit", { file_path: "a" }, {}, true)
  call("Edit", { file_path: "a" }, { staged: true })
  const diffs = updates.flatMap((u) =>
    u.sessionUpdate === "tool_call_content_chunk" && u.content.type === "diff" ? [u.content] : []
  )
  assert.deepStrictEqual(diffs, [
    { type: "diff", changes: [{ path: "/repo/a", operation: "add" }] },
    {
      type: "diff",
      changes: [{ path: "/repo/a", operation: "modify" }],
      patch: {
        format: "git_patch",
        text: "--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-old\n+new\n"
      }
    }
  ])
  assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"))
})

it("upserts todos, tasks and markdown plans and ignores malformed content", () => {
  const { call, updates } = setup()
  call("TodoWrite", {
    todos: [{ content: "build", status: "in_progress", activeForm: "building" }]
  })
  call("TodoWrite", { todos: [null] })
  call("TaskCreate", { subject: "test" }, { task: { id: "1", subject: "test" } })
  call("TaskUpdate", { taskId: "1", status: "completed" })
  call("ExitPlanMode", {}, { plan: "details", filePath: "/plan" })
  const plans = updates.flatMap((u) => (u.sessionUpdate === "plan_update" ? [u.plan] : []))
  assert.deepStrictEqual(plans, [
    {
      type: "items",
      planId: "todos",
      entries: [{ content: "build", status: "in_progress", priority: "medium" }]
    },
    {
      type: "items",
      planId: "tasks",
      entries: [{ content: "test", status: "pending", priority: "medium" }]
    },
    {
      type: "items",
      planId: "tasks",
      entries: [{ content: "test", status: "completed", priority: "medium" }]
    },
    { type: "markdown", planId: "plan", content: "details", path: "/plan" }
  ])
})

it("reports context usage including cache and cumulative USD cost", () => {
  const { messages, updates } = setup()
  messages.assistant({
    message: {
      id: "m",
      content: [],
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: 15,
        cache_creation_input_tokens: 4,
        output_tokens: 7
      }
    }
  })
  messages.finish(
    {
      usage: { input_tokens: 50, output_tokens: 10 },
      total_cost_usd: 0.1,
      modelUsage: { opus: { contextWindow: 200000 } }
    },
    "opus"
  )
  assert.deepStrictEqual(updates, [
    {
      sessionUpdate: "usage_update",
      used: 28,
      size: 200000,
      cost: { amount: 0.1, currency: "USD" }
    }
  ])
})

it("maps all SDK result variants without forwarding raw errors", () => {
  for (const [subtype, reason] of [
    ["error_max_turns", "max_turn_requests"],
    ["error_max_budget_usd", "error"],
    ["error_max_structured_output_retries", "error"],
    ["error_during_execution", "error"],
    ["success", "error"]
  ]) {
    const event = resultEnd({ subtype: subtype ?? "", is_error: true, errors: ["private"] })
    assert.strictEqual(event.stopReason, reason)
    assert.ok(!JSON.stringify(event).includes("private"))
    if (reason === "error") assert.ok("error" in event)
  }
  for (const stop_reason of ["max_tokens", "refusal", "end_turn"])
    assert.strictEqual(
      resultEnd({ subtype: "success", is_error: false, stop_reason }).stopReason,
      stop_reason
    )
})
