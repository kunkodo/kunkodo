import {
  MessageId,
  PlanId,
  ToolCallId,
  type ToolCallUpdate,
  type ToolKind
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { relative, resolve } from "node:path"
import type { DriverUpdate, TurnEnded } from "../AgentDriver.ts"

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
export function resultEnd(m: Schema.JsonObject): TurnEnded {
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
        : "Claude Code failed to complete the turn."
  return {
    type: "turn_ended",
    stopReason: "error",
    error: { code: natural(m.api_error_status) ? m.api_error_status : 1, message }
  }
}

interface Tool {
  name: string
  input: Schema.JsonObject
}
interface Task {
  content: string
  status: string
  priority: "medium"
}

export class ClaudeMessages {
  private readonly cwd: string
  private readonly update: (update: DriverUpdate) => void
  private readonly tools = new Map<string, Tool>()
  private readonly tasks = new Map<string, Task>()
  private readonly streams = new Map<string, string>()
  private readonly partials = new Map<string, Map<number, string>>()
  private lastUsage: number | undefined

  constructor(cwd: string, update: (update: DriverUpdate) => void) {
    this.cwd = cwd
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
    if (!object(event)) return
    const parent = text(m.parent_tool_use_id) ? m.parent_tool_use_id : ""
    if (event.type === "message_start" && object(event.message) && text(event.message.id)) {
      this.streams.set(parent, event.message.id)
      return
    }
    const id = this.streams.get(parent)
    if (
      !id ||
      event.type !== "content_block_delta" ||
      !object(event.delta) ||
      !natural(event.index)
    )
      return
    const { delta, index } = event
    const thought = delta.type === "thinking_delta"
    const value = thought ? delta.thinking : delta.type === "text_delta" ? delta.text : undefined
    if (!text(value)) return
    let blocks = this.partials.get(id)
    if (!blocks) {
      blocks = new Map()
      this.partials.set(id, blocks)
    }
    blocks.set(index, (blocks.get(index) ?? "") + value)
    this.chunk(id, thought, value)
  }

  assistant(m: Schema.JsonObject) {
    const msg = m.message
    if (!object(msg) || !text(msg.id) || !array(msg.content)) return
    // The CLI may send one full block before its content_block_stop, or
    // several blocks in one frame. Consume only the matching streamed prefix.
    const blocks = this.partials.get(msg.id)
    for (const [index, b] of msg.content.entries()) {
      if (!object(b)) continue
      if (b.type === "tool_use" && text(b.id) && text(b.name) && object(b.input)) {
        this.tools.set(b.id, { name: b.name, input: b.input })
        this.update({
          sessionUpdate: "tool_call_update",
          ...toolCall(ToolCallId.make(b.id), b.name, b.input),
          status: "in_progress"
        })
        if (b.name === "ExitPlanMode") this.plan(b.input)
        continue
      }
      const thought = b.type === "thinking"
      const value = thought ? b.thinking : b.type === "text" ? b.text : undefined
      if (typeof value !== "string" || !value) continue
      const blockIndex =
        msg.content.length === 1 && blocks?.size ? ([...blocks.keys()].at(-1) ?? index) : index
      const prefix = blocks?.get(blockIndex)
      if (prefix && value.startsWith(prefix)) {
        blocks?.delete(blockIndex)
        this.chunk(msg.id, thought, value.slice(prefix.length))
      } else this.chunk(msg.id, thought, value)
    }
    if (!m.parent_tool_use_id) this.lastUsage = tokenCount(msg.usage) ?? this.lastUsage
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

  private success(toolCallId: ToolCallId, { name, input }: Tool, out: Schema.JsonObject) {
    if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
      const file = out.filePath ?? input.file_path ?? input.notebook_path
      if (!text(file) || out.staged) return
      const path = resolve(this.cwd, file)
      const operation = out.type === "create" ? "add" : "modify"
      const hunks = patch(out.structuredPatch) ? out.structuredPatch : []
      const nameInRepo = relative(this.cwd, path)
      const safePath = nameInRepo && !nameInRepo.startsWith("../") && !/[\r\n\t]/.test(nameInRepo)
      const body = hunks
        .map(
          (h) =>
            `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}\n`
        )
        .join("")
      const from = operation === "add" ? "/dev/null" : "a/" + nameInRepo
      this.update({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId,
        content: {
          type: "diff",
          changes: [{ path, operation }],
          ...(body && safePath
            ? {
                patch: {
                  format: "git_patch",
                  text: `--- ${from}\n+++ b/${nameInRepo}\n${body}`
                }
              }
            : {})
        }
      })
    } else if (name === "TodoWrite" && todos(input.todos)) {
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
    } else if (name === "ExitPlanMode") this.plan(out)
    else if (name === "TaskCreate" || name === "TaskUpdate" || name === "TaskList") {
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
        this.tasks.set(id, {
          content: text(task.subject) ? task.subject : (old?.content ?? id),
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

  plan(data: Schema.JsonObject) {
    if (text(data.plan))
      this.update({
        sessionUpdate: "plan_update",
        plan: {
          type: "markdown",
          planId: PlanId.make("plan"),
          content: data.plan,
          ...(text(data.filePath) ? { path: data.filePath } : {})
        }
      })
  }

  finish(m: Schema.JsonObject, model?: string) {
    const usage = object(m.modelUsage) ? m.modelUsage : {}
    const current = (model ? usage[model] : undefined) ?? Object.values(usage)[0]
    const used = this.lastUsage ?? tokenCount(m.usage)
    this.update({
      sessionUpdate: "usage_update",
      ...(used !== undefined ? { used } : {}),
      ...(object(current) && natural(current.contextWindow) ? { size: current.contextWindow } : {}),
      ...(typeof m.total_cost_usd === "number"
        ? { cost: { amount: m.total_cost_usd, currency: "USD" } }
        : {})
    })
    this.lastUsage = undefined
    this.tools.clear()
    this.partials.clear()
    this.streams.clear()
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
