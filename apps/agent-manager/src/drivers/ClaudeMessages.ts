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
import { diffContent, wholeFile } from "./GitPatch.ts"
import { type NativeIds, ownId } from "./NativeIds.ts"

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

// The CLI's texts for these can name the account, the organization or a
// request, so it is never its own text that gets out, only one of these.
const failures: Record<string, string> = {
  authentication_failed:
    "Claude Code's login does not work any more. Run `claude` in a terminal and log in again.",
  oauth_org_not_allowed: "Your organization does not allow Claude Code with this login.",
  account_on_hold: "Your Claude account is on hold. Claude Code in a terminal says why.",
  verification_required:
    "Your Claude account has to be verified. Claude Code in a terminal says how.",
  billing_error: "There is a billing problem with your Claude account.",
  rate_limit: "Claude Code reached a usage limit of your plan.",
  overloaded: "Claude is overloaded just now. Try again later.",
  invalid_request: "Claude refused the request as invalid.",
  model_not_found: "Claude does not know this model, or your plan does not include it.",
  server_error: "Claude's service failed. Try again later.",
  max_output_tokens: "The answer reached the limit for its length.",
  cloud_credential_error: "The credentials for your cloud provider do not work."
}
const failed = "Claude Code failed to complete the turn."

/** `failure` says why the last request to the model failed, if it did. */
export function resultEnd(m: Schema.JsonObject, failure?: string): TurnEnded {
  if (m.terminal_reason === "aborted_streaming" || m.terminal_reason === "aborted_tools")
    return end("cancelled")
  if (m.subtype === "error_max_turns") return end("max_turn_requests")
  if (m.stop_reason === "max_tokens" || m.stop_reason === "model_context_window_exceeded")
    return end("max_tokens")
  if (m.stop_reason === "refusal") return end("refusal")
  if (m.subtype === "success" && m.is_error === false && !failure) return end("end_turn")
  const message =
    m.subtype === "error_max_budget_usd"
      ? "Claude reached its budget limit."
      : m.subtype === "error_max_structured_output_retries"
        ? "Claude could not produce structured output."
        : (failure ?? failed)
  return {
    type: "turn_ended",
    stopReason: "error",
    error: { code: natural(m.api_error_status) ? m.api_error_status : 1, message }
  }
}

interface Tool {
  name: string
  input: Schema.JsonObject
  /** Called by a skill that runs as a subagent: its todo list is not the session's. */
  nested: boolean
}
interface Task {
  content: string
  status: string
  priority: "medium"
}
/** A block of a message whose text arrived in pieces: what has arrived of it. */
interface Streamed {
  readonly index: number
  readonly thought: boolean
  text: string
}

/** The end of a text, which could be the start of an id. */
interface Held {
  text: string
  /** How much of it was sent all the same, since other things came after it. */
  shown: number
}

/** Turns the CLI's messages into updates, without its native ids. */
export class ClaudeMessages {
  private readonly cwd: string
  private readonly ids: NativeIds
  private readonly update: (update: DriverUpdate) => void
  private readonly tools = new Map<string, Tool>()
  private readonly tasks = new Map<string, Task>()
  /** The message that pieces belong to. */
  private streaming = ""
  /** By message: its streamed blocks that have not arrived whole. */
  private readonly streamed = new Map<string, Streamed[]>()
  /** By message: how many blocks have arrived whole. */
  private readonly arrived = new Map<string, number>()
  /** The message being told. */
  private telling = ""
  /**
   * By message: what is held of its text and of its thoughts. Clients join the
   * blocks of a message, so an id can also be split between two of them.
   */
  private readonly held = new Map<string, { readonly text: Held; readonly thoughts: Held }>()
  /** Denials can arrive from the permission callback, a frame, or the turn result. */
  private readonly denials = new Map<string, "pending" | "reported" | "explained">()
  private readonly settledCalls = new Set<string>()
  private lastUsage: number | undefined
  private failure: string | undefined

  constructor(cwd: string, ids: NativeIds, update: (update: DriverUpdate) => void) {
    this.cwd = cwd
    this.ids = ids
    this.update = update
  }

  private send(thought: boolean, value: string) {
    if (!value) return
    this.update({
      sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
      messageId: MessageId.make(ownId(this.telling)),
      content: { type: "text", text: value }
    })
  }

  private tell(id: string, thought: boolean, value: string) {
    if (id !== this.telling) {
      this.flush()
      this.telling = id
    }
    const message = this.held.get(id) ?? {
      text: { text: "", shown: 0 },
      thoughts: { text: "", shown: 0 }
    }
    this.held.set(id, message)
    const held = thought ? message.thoughts : message.text
    const shown = held.text.slice(0, held.shown)
    const [safe, rest] = this.ids.stream(held.text + value)
    held.text = rest
    held.shown = shown.startsWith(safe) ? shown.length - safe.length : 0
    // When an id took the place of what was shown, only its end is missing.
    if (!shown.startsWith(safe))
      this.send(thought, safe.startsWith(shown) ? safe.slice(shown.length) : safe)
  }

  /** Sends what is held, because something else comes next. */
  private flush() {
    const message = this.held.get(this.telling)
    for (const [thought, held] of [
      [true, message?.thoughts],
      [false, message?.text]
    ] as const) {
      if (!held || held.shown === held.text.length) continue
      const rest = this.ids.rest(held.text)
      this.send(thought, rest === held.text ? rest.slice(held.shown) : rest)
      held.shown = held.text.length
    }
  }

  /** The text has to be ours: the CLI's can name the account, or anything else. */
  notice(title: string, description?: string) {
    this.update({
      sessionUpdate: "notice",
      title,
      severity: "warning",
      ...(description ? { description } : {})
    })
  }

  /** The CLI's classifier also gives a reason we can show on the cancelled call. */
  refused(m: Schema.JsonObject) {
    if (!text(m.tool_use_id)) return
    this.denied(m.tool_use_id)
    if (m.decision_reason_type !== "classifier") return
    const id = ownId(m.tool_use_id)
    if (this.denials.get(id) === "explained") return
    const reason = text(m.decision_reason) ? `\n${this.ids.text(m.decision_reason)}` : ""
    const why = `Claude's automatic check refused this call.${reason}`
    this.flush()
    this.tools.delete(id)
    this.denials.set(id, "explained")
    this.update({
      sessionUpdate: "tool_call_update",
      toolCallId: ToolCallId.make(id),
      status: "cancelled",
      rawOutput: why,
      content: [{ type: "content", content: { type: "text", text: why } }]
    })
  }

  denied(nativeId: string) {
    const id = ownId(nativeId)
    if (!this.denials.has(id)) this.denials.set(id, "pending")
  }

  partial(m: Schema.JsonObject) {
    const event = m.event
    if (!object(event) || text(m.parent_tool_use_id)) return
    if (event.type === "message_start" && object(event.message) && text(event.message.id)) {
      this.streaming = event.message.id
      return
    }
    if (event.type === "message_stop") return this.flush()
    if (event.type !== "content_block_delta" || !object(event.delta) || !natural(event.index))
      return
    const { delta, index } = event
    const thought = delta.type === "thinking_delta"
    const value = thought ? delta.thinking : delta.type === "text_delta" ? delta.text : undefined
    if (!text(value) || !this.streaming) return
    const blocks = this.streamed.get(this.streaming) ?? []
    this.streamed.set(this.streaming, blocks)
    let block = blocks.find((candidate) => candidate.index === index)
    if (!block) blocks.push((block = { index, thought, text: "" }))
    block.text += value
    this.tell(this.streaming, thought, value)
  }

  /**
   * What is new in a block that arrives whole. The CLI repeats each streamed
   * block, usually alone in a message and in order, and can tidy its end. It can
   * leave blocks out, so the position is a good sign and no proof.
   */
  private unsent(id: string, index: number, thought: boolean, value: string) {
    const blocks = this.streamed.get(id) ?? []
    const here = blocks.findIndex((block) => block.index === index && block.thought === thought)
    const goesOn = value.startsWith(blocks[here]?.text ?? "\0")
    const same = blocks.findIndex(
      (block) => block.thought === thought && block.text.trimEnd() === value.trimEnd()
    )
    const at = goesOn || same < 0 ? here : same
    const [block] = at < 0 ? [] : blocks.splice(at, 1)
    if (!block) return value
    return value.startsWith(block.text) ? value.slice(block.text.length) : ""
  }

  assistant(m: Schema.JsonObject) {
    const msg = m.message
    if (!object(msg) || !text(msg.id) || !array(msg.content)) return
    const nested = text(m.parent_tool_use_id)
    for (const b of msg.content) {
      const index = this.arrived.get(msg.id) ?? 0
      this.arrived.set(msg.id, index + 1)
      if (!object(b)) continue
      if (b.type === "tool_use") {
        const call = this.ids.json(b)
        if (!text(b.id) || !object(call) || !text(call.name) || !object(call.input)) continue
        const id = ownId(b.id)
        this.flush()
        this.tools.set(id, { name: call.name, input: call.input, nested })
        this.update({
          sessionUpdate: "tool_call_update",
          ...toolCall(ToolCallId.make(id), call.name, call.input),
          status: "in_progress"
        })
        continue
      }
      const thought = b.type === "thinking"
      const value = thought ? b.thinking : b.type === "text" ? b.text : undefined
      // The words of a skill that runs as a subagent are for the agent that
      // called it, not the user, and the CLI's about an error are replaced.
      if (nested || m.error || typeof value !== "string") continue
      this.tell(msg.id, thought, this.unsent(msg.id, index, thought, value))
    }
    if (nested) return
    this.failure = m.error
      ? text(m.error) && Object.hasOwn(failures, m.error)
        ? failures[m.error]
        : failed
      : undefined
    if (!m.error) this.lastUsage = tokenCount(msg.usage) ?? this.lastUsage
  }

  user(m: Schema.JsonObject) {
    if (m.isReplay || !object(m.message) || !array(m.message.content)) return
    for (const raw of m.message.content) {
      const block = this.ids.json(raw)
      if (!object(raw) || !object(block)) continue
      if (block.type !== "tool_result" || !text(raw.tool_use_id)) continue
      this.flush()
      const id = ToolCallId.make(ownId(raw.tool_use_id))
      const denial = this.denials.get(id)
      // The classifier's own explanation replaces its instructions to the model.
      if (denial === "explained" && block.is_error) continue
      if (denial !== undefined) this.denials.set(id, "reported")
      const tool = this.tools.get(id)
      this.tools.delete(id)
      this.settledCalls.add(id)
      const parts = block.content
      const output =
        typeof parts === "string"
          ? parts
          : array(parts)
            ? parts
                .flatMap((p) => (object(p) && p.type === "text" && text(p.text) ? [p.text] : []))
                .join("\n")
            : ""
      const result = this.ids.json(m.tool_use_result ?? null)
      // A Bash call Claude Code moved to the background, asked to or at its
      // timeout, has returned without its command's result: its output says
      // where it went, and `rawOutput` names the task instead.
      const background =
        tool?.name === "Bash" && object(result) && text(result.backgroundTaskId)
          ? result.backgroundTaskId
          : undefined
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: denial !== undefined ? "cancelled" : block.is_error ? "failed" : "completed",
        rawOutput: background === undefined ? output : { backgroundTaskId: background }
      })
      if (output)
        this.update({
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: id,
          content: { type: "content", content: { type: "text", text: output } }
        })
      if (tool && denial === undefined && !block.is_error)
        this.success(id, tool, object(result) ? result : {})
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
          ? wholeFile("+", content)
          : (patch(out.structuredPatch) ? out.structuredPatch : [])
              .map(
                (h) =>
                  `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join("\n")}\n`
              )
              .join("")
      this.update({
        sessionUpdate: "tool_call_content_chunk",
        toolCallId,
        content: diffContent([
          {
            change: { path, operation: created ? "add" : "modify" },
            ...(hunks || created ? { hunks } : {})
          }
        ])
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
    if (array(m.permission_denials))
      for (const denial of m.permission_denials)
        if (object(denial) && text(denial.tool_use_id)) this.denied(denial.tool_use_id)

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
    this.flush()
    for (const [id, state] of this.denials) {
      if (state !== "pending" || !(this.tools.has(id) || this.settledCalls.has(id))) continue
      this.tools.delete(id)
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make(id),
        status: "cancelled"
      })
    }
    for (const id of this.tools.keys())
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make(id),
        status: cancelled ? "cancelled" : "failed"
      })
    this.tools.clear()
    this.streamed.clear()
    this.arrived.clear()
    this.held.clear()
    this.denials.clear()
    this.settledCalls.clear()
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
