import { assert, it } from "@effect/vitest"
import { SessionUpdate, ToolCallId } from "@kunkodo/protocol"
import { Schema } from "effect"
import type { DriverUpdate } from "../AgentDriver.ts"
import { ClaudeMessages, resultEnd } from "./ClaudeMessages.ts"
import { NativeIds, ownId } from "./NativeIds.ts"

function setup(id = "native-id") {
  const updates: DriverUpdate[] = []
  const ids = new NativeIds()
  ids.add(id)
  const messages = new ClaudeMessages("/repo", ids, (u) => {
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
  assert.deepStrictEqual<unknown>(
    updates.map((u) => ("content" in u ? u.content : null)),
    ["full", "part", "ial"].map((text) => ({ type: "text", text }))
  )
})

const start = (id: string) => ({ event: { type: "message_start", message: { id } } })
const delta = (index: number, text: string, type = "text") => ({
  event: { type: "content_block_delta", index, delta: { type: type + "_delta", [type]: text } }
})
const shown = (updates: DriverUpdate[]) =>
  updates.flatMap((u) =>
    "content" in u && u.content && "text" in u.content
      ? [u.sessionUpdate + " " + u.content.text]
      : []
  )

it("never repeats a streamed block, wherever the whole one is and however it differs", () => {
  const { messages, updates } = setup()
  messages.partial(start("m"))
  messages.partial(delta(0, "hmm", "thinking"))
  messages.partial(delta(1, "first "))
  messages.partial(delta(2, "second"))
  // One block per message, then one that the CLI has changed since.
  messages.assistant({ message: { id: "m", content: [{ type: "thinking", thinking: "hmm" }] } })
  messages.assistant({ message: { id: "m", content: [{ type: "text", text: "first" }] } })
  messages.assistant({ message: { id: "m", content: [{ type: "text", text: "second!" }] } })
  // A block that was never streamed is sent whole.
  messages.assistant({ message: { id: "m", content: [{ type: "text", text: "third" }] } })
  assert.deepStrictEqual(shown(updates), [
    "agent_thought_chunk hmm",
    "agent_message_chunk first ",
    "agent_message_chunk second",
    "agent_message_chunk !",
    "agent_message_chunk third"
  ])
})

const spoken = (updates: DriverUpdate[]) =>
  shown(updates)
    .filter((line) => line.startsWith("agent_message_chunk "))
    .map((line) => line.slice("agent_message_chunk ".length))
    .join("|")
const whole = (...blocks: string[]) => ({
  message: { id: "m", content: blocks.map((text) => ({ type: "text", text })) }
})

it("loses and repeats nothing, whichever blocks were streamed", () => {
  const blocks = ["first", "second", "third"]
  for (let mask = 0; mask < 8; mask++) {
    for (const together of [true, false]) {
      const { messages, updates } = setup()
      messages.partial(start("m"))
      const streamed = blocks.filter((_, i) => mask & (1 << i))
      blocks.forEach((text, i) => {
        if (mask & (1 << i)) messages.partial(delta(i, text))
      })
      if (together) messages.assistant(whole(...blocks))
      else for (const text of blocks) messages.assistant(whole(text))
      messages.endTurn(false)
      assert.deepStrictEqual(
        spoken(updates).split("|"),
        [...streamed, ...blocks.filter((text) => !streamed.includes(text))],
        `${mask} ${together}`
      )
    }
  }
})

it("sends a streamed block once when the CLI tidied it, or left out an empty one", () => {
  const { messages, updates } = setup()
  messages.partial(start("m"))
  messages.partial(delta(0, "hm", "thinking"))
  messages.partial(delta(1, "text \n"))
  messages.partial(delta(2, "more"))
  // Without the thoughts, so every position is off by one.
  messages.assistant(whole("text"))
  messages.assistant(whole("more"))
  messages.endTurn(false)
  assert.strictEqual(spoken(updates), "text \n|more")
})

it("does not take a block for another that begins like it", () => {
  for (const [streamed, blocks, expected] of [
    // Only the second was streamed.
    [{ 1: "one" }, ["one two", "one"], "oneone two"],
    // The first broke off, and the second is like the whole of it.
    [{ 0: "on", 1: "one" }, ["one", "one"], "ononee"]
  ] as const) {
    const { messages, updates } = setup()
    messages.partial(start("m"))
    for (const [index, text] of Object.entries(streamed))
      messages.partial(delta(Number(index), text))
    for (const text of blocks) messages.assistant(whole(text))
    messages.endTurn(false)
    assert.strictEqual(spoken(updates).replaceAll("|", ""), expected)
  }
})

it("keeps the end of a text that breaks off, unless it is most of an id", () => {
  for (const [piece, text] of [
    ["all tests n", "all tests n"],
    ["see native-i", "see [session]"]
  ] as const) {
    const { messages, updates } = setup()
    messages.partial(start("m"))
    messages.partial(delta(0, piece))
    messages.endTurn(true)
    assert.strictEqual(spoken(updates).replaceAll("|", ""), text)
  }
})

it("hides an id split over adjacent blocks, streamed or whole", () => {
  for (const streamed of [true, false]) {
    const { messages, updates } = setup()
    const blocks = ["at /t/nat", "ive-i", "d/a"]
    if (streamed) {
      messages.partial(start("m"))
      blocks.forEach((text, i) => messages.partial(delta(i, text)))
    }
    for (const text of blocks) messages.assistant(whole(text))
    messages.endTurn(false)
    assert.strictEqual(spoken(updates).replaceAll("|", ""), "at /t/[session]/a")
  }
})

it("sends held text before what follows it", () => {
  const { messages, updates } = setup()
  messages.partial(start("m"))
  messages.partial(delta(0, "an"))
  messages.assistant({
    message: {
      id: "m",
      content: [
        { type: "text", text: "an" },
        { type: "tool_use", id: "t", name: "Bash", input: {} }
      ]
    }
  })
  messages.partial(start("m2"))
  messages.partial(delta(0, "then"))
  messages.partial(start("m3"))
  messages.partial(delta(0, "last"))
  messages.endTurn(false)
  assert.deepStrictEqual(
    updates.map((u) => ("messageId" in u ? u.messageId : u.sessionUpdate)),
    ["m", "m", "tool_call_update", "m2", "m2", "m3", "tool_call_update"].map((id) =>
      id.startsWith("m") ? ownId(id) : id
    )
  )
})

it("replaces the CLI's own error texts, which can name the account", () => {
  for (const [code, message] of [
    ["authentication_failed", /log in/i],
    ["rate_limit", /limit/],
    ["me@example.com", /^Claude Code failed to complete the turn\.$/],
    ["constructor", /^Claude Code failed to complete the turn\.$/]
  ] as const) {
    for (const is_error of [true, false]) {
      const { messages, updates } = setup()
      messages.assistant({
        error: code,
        message: { id: "m", content: [{ type: "text", text: "me@example.com cannot log in" }] }
      })
      const event = messages.finish({ subtype: "success", is_error, stop_reason: "end_turn" })
      messages.endTurn(false)
      assert.deepStrictEqual(updates, [])
      assert.ok(event.stopReason === "error")
      assert.match(event.error.message, message)
      assert.ok(!event.error.message.includes("@"))
    }
  }
})

it("does not complete an id of which it has sent the beginning", () => {
  const value = "here native-id, done"
  const tool = { type: "tool_use", id: "t", name: "Bash", input: {} }
  for (const between of [
    { event: { type: "message_stop" } },
    // Another message, and then the rest of this one.
    "message",
    "tool"
  ]) {
    for (const rest of [[value], ["here native-", "id, done"]]) {
      const { messages, updates } = setup()
      messages.partial(start("m"))
      messages.partial(delta(0, "here nat"))
      if (between === "message") {
        messages.partial(start("other"))
        messages.partial(delta(0, "!"))
      } else if (between === "tool") messages.assistant({ message: { id: "x", content: [tool] } })
      else messages.partial(between as Schema.JsonObject)
      messages.partial(start("m"))
      // Either whole, or streamed on.
      if (rest.length === 1) messages.assistant(whole(value))
      else for (const piece of ["ive-", "id, done"]) messages.partial(delta(0, piece))
      messages.endTurn(false)
      const said = updates.flatMap((u) =>
        u.sessionUpdate === "agent_message_chunk" &&
        u.messageId === ownId("m") &&
        u.content.type === "text"
          ? [u.content.text]
          : []
      )
      assert.strictEqual(said.join(""), "here nat[session], done")
    }
  }
})

it("goes on after a held text that turned out to be no id", () => {
  for (const next of ["ure", "i", "ive-", "n", "!"]) {
    const { messages, updates } = setup()
    messages.partial(start("m"))
    messages.partial(delta(0, "nat"))
    messages.partial({ event: { type: "message_stop" } })
    for (const piece of [next, " end"]) messages.partial(delta(0, piece))
    messages.endTurn(false)
    assert.strictEqual(spoken(updates).replaceAll("|", ""), `nat${next} end`)
  }
})

it("repeats nothing of a held text that begins again", () => {
  const { messages, updates } = setup("nana-id")
  messages.partial(start("m"))
  for (const piece of ["nana", undefined, "na", undefined, "na!"])
    messages.partial(piece ? delta(0, piece) : { event: { type: "message_stop" } })
  messages.endTurn(false)
  assert.strictEqual(spoken(updates).replaceAll("|", ""), "nananana!")
})

it("hides native ids in what a tool call did", () => {
  const { call, updates } = setup()
  const content = "in native-id"
  call("Write", { file_path: "a", content }, { type: "create", filePath: "/native-id", content })
  assert.ok(
    updates.some((u) => u.sessionUpdate === "tool_call_content_chunk" && u.content.type === "diff")
  )
  assert.ok(!JSON.stringify(updates).includes("native-id"))
})

it("gives messages and tool calls ids of its own, the same each time", () => {
  const { messages, updates } = setup()
  for (let i = 0; i < 2; i++) {
    messages.assistant({
      message: {
        id: "msg-native-id",
        content: [
          { type: "text", text: "x" },
          { type: "tool_use", id: "call-native-id", name: "Bash", input: {} }
        ]
      }
    })
    messages.user({
      message: { content: [{ type: "tool_result", tool_use_id: "call-native-id" }] }
    })
  }
  const ids = updates.map((u) =>
    "toolCallId" in u ? u.toolCallId : "messageId" in u ? u.messageId : ""
  )
  const [message, call] = [ownId("msg-native-id"), ownId("call-native-id")]
  assert.deepStrictEqual(ids, [message, call, call, message, call, call])
  assert.ok(!/native|call|msg/.test(ids.join()))
})

it("hides a native id split between two pieces and keeps the text around it", () => {
  const { messages, updates } = setup()
  messages.partial(start("m"))
  for (const piece of ["in /t/nat", "ive-i", "d/a. Done, n"]) messages.partial(delta(0, piece))
  messages.assistant({
    message: { id: "m", content: [{ type: "text", text: "in /t/native-id/a. Done, n" }] }
  })
  messages.endTurn(false)
  assert.strictEqual(
    shown(updates)
      .map((text) => text.replace("agent_message_chunk ", ""))
      .join(""),
    "in /t/[session]/a. Done, n"
  )
})

it("keeps the words and the todo list of a forked skill out of the session, but not its tool calls", () => {
  const { messages, updates } = setup()
  const sub = { parent_tool_use_id: "task" }
  messages.partial({ ...start("s"), ...sub })
  messages.partial({ ...delta(0, "inner"), ...sub })
  const todos = [{ content: "inner", status: "pending" }]
  messages.assistant({
    ...sub,
    message: {
      id: "s",
      content: [
        { type: "text", text: "inner" },
        { type: "tool_use", id: "t", name: "TodoWrite", input: { todos } }
      ]
    }
  })
  messages.user({ message: { content: [{ type: "tool_result", tool_use_id: "t" }] } })
  assert.deepStrictEqual(
    updates.map((u) => u.sessionUpdate),
    ["tool_call_update", "tool_call_update"]
  )
})

const bashUse = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: "rm a" } })
const refusal = (id: string, more: Schema.JsonObject) => ({
  type: "system",
  subtype: "permission_denied",
  tool_name: "Bash",
  tool_use_id: id,
  message: "Instructions for the model.",
  ...more
})
it("shows a call that the classifier refused as refused, with its reason and nothing else", () => {
  const { messages, updates } = setup()
  const result = (id: string, is_error: boolean, content: string) =>
    messages.user({
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] }
    })
  messages.assistant({ message: { id: "m", content: ["a", "b", "c", "d"].map(bashUse) } })
  const before = updates.length
  messages.refused(
    refusal("a", { decision_reason_type: "classifier", decision_reason: "Deletes native-id." })
  )
  messages.refused(refusal("b", { decision_reason_type: "classifier" }))
  // Others are told by their result.
  messages.refused(refusal("c", { decision_reason_type: "mode" }))
  const said = [
    ["a", "Claude's automatic check refused this call.\nDeletes [session]."],
    ["b", "Claude's automatic check refused this call."]
  ] as const
  assert.deepStrictEqual<unknown>(
    updates.slice(before),
    said.map(([id, why]) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: ownId(id),
      status: "cancelled",
      rawOutput: why,
      content: [{ type: "content", content: { type: "text", text: why } }]
    }))
  )
  const refused = updates.length
  result("a", true, "Instructions for the model.")
  messages.endTurn(false)
  // Neither the result nor the end of the turn changes what is shown of the two.
  assert.deepStrictEqual(
    updates
      .slice(refused)
      .map((u) => ("toolCallId" in u ? [u.toolCallId, "status" in u && u.status] : [])),
    [
      [ownId("c"), "cancelled"],
      [ownId("d"), "failed"]
    ]
  )
})

it("settles tool calls that have no result when the turn ends", () => {
  for (const cancelled of [true, false]) {
    const { messages, updates } = setup()
    messages.assistant({
      message: { id: "m", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] }
    })
    messages.endTurn(cancelled)
    messages.endTurn(cancelled)
    assert.deepStrictEqual<unknown>(updates.slice(1), [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: ownId("t"),
        status: cancelled ? "cancelled" : "failed"
      }
    ])
  }
})

it("represents successful writes and edits as diffs, never failed or staged edits", () => {
  const { call, updates } = setup()
  call("Write", { file_path: "a", content: "x\ny" }, { type: "create", filePath: "a" })
  call("Write", { file_path: "/é b", content: "" }, { type: "create", filePath: "/é b" })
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
    {
      type: "diff",
      changes: [{ path: "/repo/a", operation: "add" }],
      patch: {
        format: "git_patch",
        text:
          "diff --git /repo/a /repo/a\nnew file mode 100644\n--- /dev/null\n+++ /repo/a\n" +
          "@@ -0,0 +1,2 @@\n+x\n+y\n\\ No newline at end of file\n"
      }
    },
    {
      type: "diff",
      changes: [{ path: "/é b", operation: "add" }],
      patch: {
        format: "git_patch",
        text:
          'diff --git "/\\303\\251 b" "/\\303\\251 b"\nnew file mode 100644\n' +
          '--- /dev/null\n+++ "/\\303\\251 b"\n'
      }
    },
    {
      type: "diff",
      changes: [{ path: "/repo/a", operation: "modify" }],
      patch: {
        format: "git_patch",
        text: "diff --git /repo/a /repo/a\n--- /repo/a\n+++ /repo/a\n@@ -1,1 +1,1 @@\n-old\n+new\n"
      }
    }
  ])
  assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "failed"))
})

it("upserts todos and tasks and ignores malformed or unknown ones", () => {
  const { call, updates } = setup()
  call("TodoWrite", {
    todos: [{ content: "build", status: "in_progress", activeForm: "building" }]
  })
  call("TodoWrite", { todos: [null] })
  call("TaskCreate", { subject: "test" }, { task: { id: "1", subject: "test" } })
  call("TaskUpdate", { taskId: "1", status: "completed" })
  call("TaskUpdate", { taskId: "from-before-the-restart", status: "completed" })
  const plans = updates.flatMap((u) => (u.sessionUpdate === "plan_update" ? [u.plan] : []))
  assert.deepStrictEqual<unknown>(plans, [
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
    }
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

it("sends no usage without figures, and names the kind of API error", () => {
  const { messages, updates } = setup()
  messages.assistant({ error: "rate_limit", message: { id: "m", content: [] } })
  const event = messages.finish({ subtype: "success", is_error: true, result: "private" })
  assert.deepStrictEqual(updates, [])
  assert.deepStrictEqual(event, {
    type: "turn_ended",
    stopReason: "error",
    error: { code: 1, message: "Claude Code reached a usage limit of your plan." }
  })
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

it("marks a denied Bash result as cancelled even when the CLI reports an error", () => {
  const { messages, updates } = setup()
  const id = "denied"
  messages.assistant({ message: { id: "m", content: [bashUse(id)] } })
  messages.denied(id)
  messages.user({
    message: {
      content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "Declined" }]
    }
  })
  assert.deepStrictEqual(updates.at(-2), {
    sessionUpdate: "tool_call_update",
    toolCallId: ToolCallId.make(ownId(id)),
    status: "cancelled",
    rawOutput: "Declined"
  })
})

it("reconciles a permission denial reported only in the turn result", () => {
  const { messages, updates } = setup()
  const id = "hook"
  messages.assistant({ message: { id: "m", content: [bashUse(id)] } })
  messages.user({
    message: {
      content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "Refused" }]
    }
  })
  messages.finish({
    subtype: "success",
    permission_denials: [{ tool_use_id: id, tool_name: "Bash", tool_input: { command: "rm a" } }]
  })
  messages.endTurn(false)
  assert.deepStrictEqual(
    updates.flatMap((update) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === ownId(id)
        ? [update.status]
        : []
    ),
    ["in_progress", "failed", "cancelled"]
  )
})

it("names the task of a Bash call moved to the background, not its output", () => {
  const { call, updates } = setup()
  call(
    "Bash",
    { command: "pnpm test" },
    { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1", timedOutAfterMs: 120000 }
  )
  const result = updates.find(
    (u) => u.sessionUpdate === "tool_call_update" && "status" in u && u.status === "completed"
  )
  assert.deepInclude(result, { rawOutput: { backgroundTaskId: "b1" } })
  call("Bash", { command: "pnpm test" })
  assert.deepInclude(
    updates.findLast((u) => "rawOutput" in u),
    { rawOutput: "result" }
  )
})
