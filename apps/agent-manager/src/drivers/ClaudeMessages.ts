import {
  MessageId,
  PlanId,
  ToolCallId,
  type ToolCallUpdate,
  type ToolKind
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { resolve } from "node:path"
import type { DriverUpdate, TurnEnded } from "../AgentDriver.ts"
import type { NativeIds } from "./NativeIds.ts"

// Validate just the fields consumed here. The installed CLI can be newer
// than the SDK. In particular, new block and system message types are common.
const object = Schema.is(Schema.JsonObject)
const array = Schema.is(Schema.Array(Schema.Json))
const text = Schema.is(Schema.NonEmptyString)
const natural = Schema.is(Schema.Natural)
const taskStatus = Schema.is(Schema.Literals(["pending", "in_progress", "completed"]))
const todos = Schema.is(
  Schema.Array(
    Schema.Struct({
      content: Schema.String,
      status: Schema.Literals(["pending", "in_progress", "completed"])
    })
  )
)
const patch = Schema.is(
  Schema.Array(
    Schema.Struct({
      oldStart: Schema.Natural,
      oldLines: Schema.Natural,
      newStart: Schema.Natural,
      newLines: Schema.Natural,
      lines: Schema.Array(Schema.String)
    })
  )
)
const kinds: Record<string, ToolKind> = {
  Read: "read",
  Edit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  Grep: "search",
  Glob: "search",
  WebSearch: "search",
  WebFetch: "fetch",
  EnterPlanMode: "switch_mode",
  ExitPlanMode: "switch_mode"
}

export function toolCall(id: ToolCallId, name: string, input: Schema.JsonObject): ToolCallUpdate {
  const title = input.description || input.command || input.file_path
  return {
    toolCallId: id,
    name,
    kind: Object.hasOwn(kinds, name) ? (kinds[name] ?? "other") : "other",
    title: text(title) ? title : name,
    rawInput: input,
    ...(text(input.file_path) ? { locations: [{ path: input.file_path }] } : {})
  }
}

const end = (stopReason: Exclude<TurnEnded["stopReason"], "error">): TurnEnded => ({
  type: "turn_ended",
  stopReason
})
export function resultEnd(m: Schema.JsonObject, cause?: string): TurnEnded {
  if (m.terminal_reason === "aborted_streaming" || m.terminal_reason === "aborted_tools")
    return end("cancelled")
  if (m.subtype === "error_max_turns") return end("max_turn_requests")
  if (m.stop_reason === "max_tokens" || m.stop_reason === "model_context_window_exceeded")
    return end("max_tokens")
  if (m.stop_reason === "refusal") return end("refusal")
  if (m.subtype === "success" && m.is_error === false) return end("end_turn")
  const message =
    m.subtype === "error_max_budget_usd"
      ? "Claude reached its budget limit."
      : m.subtype === "error_max_structured_output_retries"
        ? "Claude could not produce structured output."
        : "Claude Code failed to complete the turn" + (cause ? " (" + cause + ")." : ".")
  return {
    type: "turn_ended",
    stopReason: "error",
    error: { code: natural(m.api_error_status) ? m.api_error_status : 1, message }
  }
}

interface Tool {
  name: string
  input: Schema.JsonObject
  /** Called by a subagent, whose todo list is not the session's. */
  nested: boolean
}
interface Task {
  content: string
  status: string
  priority: "medium"
}
/** A block of the current message whose text arrived in pieces. */
interface Streamed {
  index: number
  thought: boolean
  sent: string
  held: string
}

// Paths in a git_patch are absolute and have no a/ or b/ prefix (ACP v2).
// Git quotes the ones with unusual characters, byte by byte.
function quote(path: string) {
  if (/^[ !#-[\]-~]*$/.test(path)) return path
  const bytes = [...Buffer.from(path)].map((byte) =>
    byte < 32 || byte > 126 || byte === 34 || byte === 92
      ? "\\" + byte.toString(8).padStart(3, "0")
      : String.fromCharCode(byte)
  )
  return '"' + bytes.join("") + '"'
}

function gitPatch(path: string, created: boolean, hunks: string) {
  const name = quote(path)
  return (
    `diff --git ${name} ${name}\n` +
    (created ? "new file mode 100644\n--- /dev/null\n" : `--- ${name}\n`) +
    `+++ ${name}\n${hunks}`
  )
}

function createdHunk(content: string) {
  const lines = content.split("\n")
  const complete = lines.at(-1) === ""
  if (complete) lines.pop()
  if (!lines.length) return ""
  return (
    `@@ -0,0 +1,${lines.length} @@\n` +
    lines.map((line) => `+${line}\n`).join("") +
    (complete ? "" : "\\ No newline at end of file\n")
  )
}

/**
 * Turns the CLI's messages into updates. Their native ids are already hidden,
 * except where the pieces of a streamed text only join up here.
 */
export class ClaudeMessages {
  private readonly cwd: string
  private readonly ids: NativeIds
  private readonly update: (update: DriverUpdate) => void
  private readonly tools = new Map<string, Tool>()
  private readonly tasks = new Map<string, Task>()
  private streaming = ""
  private readonly streamed = new Map<string, Streamed[]>()
  private lastUsage: number | undefined
  /** Why the last model request failed, as one of the CLI's error codes. */
  private failure: string | undefined

  constructor(cwd: string, ids: NativeIds, update: (update: DriverUpdate) => void) {
    this.cwd = cwd
    this.ids = ids
    this.update = update
  }

  private chunk(id: string, thought: boolean, value: string) {
    if (!value || !id) return
    this.update({
      sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
      messageId: MessageId.make(id),
      content: { type: "text", text: value }
    })
  }

  notice(title: string, warning: boolean) {
    this.update({ sessionUpdate: "notice", title, severity: warning ? "warning" : "info" })
  }

  partial(m: Schema.JsonObject) {
    const event = m.event
    if (!object(event) || text(m.parent_tool_use_id)) return
    if (event.type === "message_start" && object(event.message) && text(event.message.id)) {
      this.streaming = event.message.id
      return
    }
    if (event.type !== "content_block_delta" || !object(event.delta) || !natural(event.index))
      return
    const { delta, index } = event
    const thought = delta.type === "thinking_delta"
    const value = thought ? delta.thinking : delta.type === "text_delta" ? delta.text : undefined
    if (!text(value) || !this.streaming) return
    const blocks = this.streamed.get(this.streaming) ?? []
    this.streamed.set(this.streaming, blocks)
    let block = blocks.find((candidate) => candidate.index === index)
    if (!block) blocks.push((block = { index, thought, sent: "", held: "" }))
    const [safe, held] = this.ids.stream(block.held + value)
    block.held = held
    block.sent += safe
    this.chunk(this.streaming, thought, safe)
  }

  assistant(m: Schema.JsonObject) {
    const msg = m.message
    if (!object(msg) || !text(msg.id) || !array(msg.content)) return
    const nested = text(m.parent_tool_use_id)
    for (const b of msg.content) {
      if (!object(b)) continue
      if (b.type === "tool_use" && text(b.id) && text(b.name) && object(b.input)) {
        this.tools.set(b.id, { name: b.name, input: b.input, nested })
        this.update({
          sessionUpdate: "tool_call_update",
          ...toolCall(ToolCallId.make(b.id), b.name, b.input),
          status: "in_progress"
        })
        continue
      }
      // A subagent's words are for the agent that called it, not the user.
      const thought = b.type === "thinking"
      const value = thought ? b.thinking : b.type === "text" ? b.text : undefined
      if (nested || typeof value !== "string") continue
      // The CLI repeats each streamed block whole, usually alone in a message,
      // so its position there says nothing. Blocks of one kind keep their
      // order. Send only what streaming has not, and nothing if they differ.
      const blocks = this.streamed.get(msg.id) ?? []
      const at = blocks.findIndex((candidate) => candidate.thought === thought)
      const [block] = at < 0 ? [] : blocks.splice(at, 1)
      if (!block) this.chunk(msg.id, thought, value)
      else if (value.startsWith(block.sent))
        this.chunk(msg.id, thought, value.slice(block.sent.length))
    }
    if (nested) return
    this.lastUsage = tokenCount(msg.usage) ?? this.lastUsage
    this.failure = text(m.error) ? m.error : undefined
  }

  user(m: Schema.JsonObject) {
    if (m.isReplay || !object(m.message) || !array(m.message.content)) return
    for (const block of m.message.content) {
      if (!object(block) || block.type !== "tool_result" || !text(block.tool_use_id)) continue
      const id = ToolCallId.make(block.tool_use_id)
      const tool = this.tools.get(id)
      this.tools.delete(id)
      const parts = block.content
      const output =
        typeof parts === "string"
          ? parts
          : array(parts)
            ? parts
                .flatMap((p) => (object(p) && p.type === "text" && text(p.text) ? [p.text] : []))
                .join("\n")
            : ""
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: block.is_error ? "failed" : "completed",
        rawOutput: output
      })
      if (output)
        this.update({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: id,
          content: { type: "content", content: { type: "text", text: output } }
        })
      if (tool && !block.is_error)
        this.success(id, tool, object(m.tool_use_result) ? m.tool_use_result : {})
    }
  }

  private success(toolCallId: ToolCallId, { name, input, nested }: Tool, out: Schema.JsonObject) {
    if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
      const file = out.filePath ?? input.file_path ?? input.notebook_path
      if (!text(file) || out.staged) return
      const path = resolve(this.cwd, file)
      const created = out.type === "create"
      // A hook can change what is written, so the result goes first.
      const content = out.content ?? input.content
      const hunks =
        created && typeof content === "string"
          ? createdHunk(content)
          : (patch(out.structuredPatch) ? out.structuredPatch : [])
              .map(
                (h) =>
                  `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}\n`
              )
              .join("")
      this.update({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId,
        content: {
          type: "diff",
          changes: [{ path, operation: created ? "add" : "modify" }],
          ...(hunks || created
            ? { patch: { format: "git_patch", text: gitPatch(path, created, hunks) } }
            : {})
        }
      })
    } else if (nested) return
    else if (name === "TodoWrite" && todos(input.todos)) {
      this.update({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: PlanId.make("todos"),
          entries: input.todos.map(({ content, status }) => ({
            content,
            status,
            priority: "medium"
          }))
        }
      })
    } else if (name === "TaskCreate" || name === "TaskUpdate" || name === "TaskList") {
      if (out.success === false) return
      if (name === "TaskList" && array(out.tasks)) this.tasks.clear()
      for (const task of name === "TaskList" && array(out.tasks)
        ? out.tasks
        : [out.task ?? input]) {
        if (!object(task)) continue
        const id = task.id ?? task.taskId
        if (!text(id)) continue
        if (task.status === "deleted") {
          this.tasks.delete(id)
          continue
        }
        const old = this.tasks.get(id)
        // Created before this process resumed the session: its name is unknown
        // until the agent lists the tasks.
        const content = text(task.subject) ? task.subject : old?.content
        if (!content) return
        this.tasks.set(id, {
          content,
          status: taskStatus(task.status) ? task.status : (old?.status ?? "pending"),
          priority: "medium"
        })
      }
      this.update({
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: PlanId.make("tasks"), entries: [...this.tasks.values()] }
      })
    }
  }

  /** The turn's result. Reports its usage and says how it ended. */
  finish(m: Schema.JsonObject, model?: string) {
    const usage = object(m.modelUsage) ? m.modelUsage : {}
    const current = (model ? usage[model] : undefined) ?? Object.values(usage)[0]
    const used = this.lastUsage ?? tokenCount(m.usage)
    const report = {
      ...(used !== undefined ? { used } : {}),
      ...(object(current) && natural(current.contextWindow) ? { size: current.contextWindow } : {}),
      ...(typeof m.total_cost_usd === "number"
        ? { cost: { amount: m.total_cost_usd, currency: "USD" } }
        : {})
    }
    if (Object.keys(report).length) this.update({ sessionUpdate: "usage_update", ...report })
    return resultEnd(m, this.failure)
  }

  /** Called once as each turn ends, whatever ended it. */
  endTurn(cancelled: boolean) {
    for (const id of this.tools.keys())
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make(id),
        status: cancelled ? "cancelled" : "failed"
      })
    this.tools.clear()
    this.streamed.clear()
    this.streaming = ""
    this.lastUsage = undefined
    this.failure = undefined
  }
}

function tokenCount(usage: unknown) {
  if (!object(usage) || !natural(usage.input_tokens) || !natural(usage.output_tokens))
    return undefined
  return (
    usage.input_tokens +
    usage.output_tokens +
    (natural(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0) +
    (natural(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0)
  )
}
