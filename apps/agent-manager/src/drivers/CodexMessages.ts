import { MessageId, PlanId, ToolCallId, type ToolCallUpdate } from "@kunkodo/protocol"
import { Schema } from "effect"
import { resolve } from "node:path"
import type { DriverUpdate, TurnEnded } from "../AgentDriver.ts"
import { diffContent, type FileChange, wholeFile } from "./GitPatch.ts"
import type { NativeIds } from "./NativeIds.ts"

// Only the fields used here. The installed Codex can be newer than this
// driver, so whatever does not match one of these is left out.
const maybe = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const item = <T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) =>
  Schema.Struct({ type: Schema.Literal(type), id: Schema.NonEmptyString, ...fields })

const Changes = Schema.Array(
  Schema.Struct({
    path: Schema.NonEmptyString,
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literals(["add", "delete"]) }),
      Schema.Struct({ type: Schema.Literal("update"), move_path: maybe(Schema.String) })
    ]),
    diff: Schema.String
  })
)
const Item = Schema.Union([
  item("agentMessage", { text: Schema.String }),
  item("reasoning", {
    summary: Schema.Array(Schema.String),
    content: Schema.Array(Schema.String)
  }),
  item("plan", { text: Schema.String }),
  item("commandExecution", {
    command: Schema.String,
    cwd: Schema.String,
    status: Schema.String,
    aggregatedOutput: maybe(Schema.String),
    exitCode: maybe(Schema.Finite)
  }),
  item("fileChange", { changes: Changes, status: Schema.String }),
  item("mcpToolCall", {
    server: Schema.String,
    tool: Schema.String,
    status: Schema.String,
    arguments: Schema.Json,
    result: maybe(Schema.Struct({ content: Schema.Array(Schema.Json) })),
    error: maybe(Schema.Struct({ message: Schema.String }))
  }),
  item("webSearch", {
    query: Schema.String,
    action: maybe(
      Schema.Struct({
        type: Schema.String,
        query: maybe(Schema.String),
        queries: maybe(Schema.Array(Schema.String)),
        url: maybe(Schema.String)
      })
    )
  })
])
type Item = typeof Item.Type
type ItemOf<T extends Item["type"]> = Extract<Item, { type: T }>

const isItem = Schema.is(Schema.Struct({ item: Item }))
const isDelta = Schema.is(Schema.Struct({ itemId: Schema.NonEmptyString, delta: Schema.String }))
const summaryIndex = Schema.is(Schema.Struct({ summaryIndex: Schema.Natural }))
const contentIndex = Schema.is(Schema.Struct({ contentIndex: Schema.Natural }))
const isPlan = Schema.is(
  Schema.Struct({
    plan: Schema.Array(
      Schema.Struct({
        step: Schema.String,
        status: Schema.Literals(["pending", "inProgress", "completed"])
      })
    )
  })
)
const isUsage = Schema.is(
  Schema.Struct({
    tokenUsage: Schema.Struct({
      last: Schema.Struct({ totalTokens: Schema.Natural }),
      modelContextWindow: maybe(Schema.Natural)
    })
  })
)
const isReroute = Schema.is(
  Schema.Struct({ fromModel: Schema.NonEmptyString, toModel: Schema.NonEmptyString })
)
const isText = Schema.is(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.NonEmptyString })
)

export const Turn = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.String,
  error: maybe(Schema.Struct({ message: Schema.String, codexErrorInfo: maybe(Schema.Json) }))
})

/**
 * The command a user would recognise. Codex runs every command as
 * `/bin/zsh -lc '…'`; take that off only where what is left is exactly what
 * the shell is given.
 */
export function shownCommand(command: string) {
  const [, single, double, bare] =
    /^(?:\/[\w./-]*\/)?(?:ba|z)?sh -l?c (?:'([^']*)'|"((?:[^"\\]|\\[^])*)"|([\w@%+=:,./-]+))$/.exec(
      command
    ) ?? []
  return single || double?.replace(/\\(["\\$`])/g, "$1") || bare || command
}

const fileChanges = (cwd: string, { changes }: ItemOf<"fileChange">): FileChange[] =>
  changes.map(({ path: file, kind, diff }) => {
    const path = resolve(cwd, file)
    if (kind.type !== "update")
      return {
        change: { path, operation: kind.type },
        hunks: wholeFile(kind.type === "add" ? "+" : "-", diff)
      }
    const { move_path: target } = kind
    // Codex puts a line about the move behind the hunks, for people.
    const moved = target ? `\n\nMoved to: ${target}` : ""
    const text = moved && diff.endsWith(moved) ? diff.slice(0, -moved.length) : diff
    // Leave out file headers, if there are any: the patch has its own.
    const start = /^@@ /m.exec(text)?.index ?? text.length
    const body = text.slice(start)
    const hunks = body && !body.endsWith("\n") ? body + "\n" : body
    return target
      ? { change: { path: resolve(cwd, target), operation: "move", oldPath: path }, hunks }
      : { change: { path, operation: "modify" }, hunks }
  })

/** What Codex wants to do or did, without how it went. */
function toolCall(cwd: string, source: Item): ToolCallUpdate | undefined {
  const toolCallId = ToolCallId.make(source.id)
  switch (source.type) {
    case "commandExecution": {
      const { command, cwd: folder } = source
      return {
        toolCallId,
        name: "shell",
        kind: "execute",
        title: shownCommand(command),
        rawInput: { command, cwd: folder }
      }
    }
    case "fileChange": {
      const changes = fileChanges(cwd, source).map(({ change }) => change)
      const paths = changes.map(({ path }) => path)
      return {
        toolCallId,
        name: "apply_patch",
        kind: "edit",
        title: paths.join(", ") || "Edit files",
        locations: paths.map((path) => ({ path })),
        rawInput: { changes }
      }
    }
    case "mcpToolCall":
      return {
        toolCallId,
        name: `mcp__${source.server}__${source.tool}`,
        kind: "other",
        title: `${source.server}: ${source.tool}`,
        rawInput: source.arguments
      }
    case "webSearch": {
      const { query, action } = source
      const what = action?.url || action?.query || action?.queries?.join(", ") || query
      return {
        toolCallId,
        name: "web_search",
        kind: action?.url ? "fetch" : "search",
        title: what || "Web search",
        rawInput: { query, ...(action ? { action } : {}) }
      }
    }
    default:
      return undefined
  }
}

/** Why a turn failed, where the protocol has a reason of its own for it. */
const stopReasons: Record<string, "max_tokens" | "refusal"> = {
  contextWindowExceeded: "max_tokens",
  cyberPolicy: "refusal",
  bioPolicy: "refusal",
  misalignmentPolicyViolation: "refusal"
}
const withHttpStatus = Schema.is(
  Schema.Record(Schema.String, Schema.Struct({ httpStatusCode: Schema.Int }))
)
const httpStatus = (info: unknown) =>
  withHttpStatus(info) ? Object.values(info)[0]?.httpStatusCode : undefined

/**
 * Turns the app-server's notifications about the running turn into updates.
 * Native ids in them are already hidden, except where the pieces of a streamed
 * text only join up here.
 */
export class CodexMessages {
  private readonly cwd: string
  private readonly ids: NativeIds
  private readonly update: (update: DriverUpdate) => void
  /** Tool calls that have not ended. */
  private readonly tools = new Map<string, Item>()
  /** What has been sent of each text that arrives in pieces. */
  private readonly streamed = new Map<string, { sent: string; held: string }>()
  private readonly parts = new Set<string>()
  /** Tool calls of earlier turns, which were reported as ended with the turn. */
  private readonly abandoned = new Set<string>()

  constructor(cwd: string, ids: NativeIds, update: (update: DriverUpdate) => void) {
    this.cwd = cwd
    this.ids = ids
    this.update = update
  }

  notice(severity: "info" | "warning", title: string, description?: string) {
    this.update({
      sessionUpdate: "notice",
      severity,
      title,
      ...(description ? { description } : {})
    })
  }

  private text(kind: "message" | "thought" | "output", id: string, text: string | undefined) {
    if (!text) return
    const content = { type: "text", text } as const
    this.update(
      kind === "output"
        ? {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: ToolCallId.make(id),
            content: { type: "content", content }
          }
        : {
            sessionUpdate: kind === "thought" ? "agent_thought_chunk" : "agent_message_chunk",
            messageId: MessageId.make(id),
            content
          }
    )
  }

  /** The next piece of a text, without an end that could start a native id. */
  private piece(key: string, value: string) {
    const text = this.streamed.get(key) ?? { sent: "", held: "" }
    this.streamed.set(key, text)
    const [safe, held] = this.ids.stream(text.held + value)
    text.sent += safe
    text.held = held
    return safe
  }

  /**
   * What is left to send of a text that is now complete, or undefined when the
   * pieces were not the start of it.
   */
  private rest(key: string, whole: string) {
    const { sent } = this.streamed.get(key) ?? { sent: "" }
    this.streamed.delete(key)
    return whole.startsWith(sent) ? whole.slice(sent.length) : undefined
  }

  /** Reasoning comes in parts, which are paragraphs of one thought. */
  private thought(id: string, index: number, text: string | undefined) {
    if (!text) return
    const part = `${id} ${index}`
    const next = index > 0 && !this.parts.has(part)
    this.parts.add(part)
    this.text("thought", id, (next ? "\n\n" : "") + text)
  }

  /** Returns false for a notification that says nothing a user needs. */
  receive(method: string, params: Schema.Json): boolean {
    switch (method) {
      case "item/started":
        if (isItem(params)) this.itemStarted(params.item)
        return true
      case "item/completed":
        if (isItem(params) && !this.abandoned.has(params.item.id)) this.itemCompleted(params.item)
        return true
      case "item/agentMessage/delta":
        if (isDelta(params))
          this.text("message", params.itemId, this.piece(params.itemId, params.delta))
        return true
      case "item/commandExecution/outputDelta":
        if (isDelta(params) && !this.abandoned.has(params.itemId))
          this.text("output", params.itemId, this.piece(params.itemId, params.delta))
        return true
      case "item/reasoning/summaryTextDelta":
        if (isDelta(params) && summaryIndex(params)) {
          const { itemId: id, summaryIndex: index, delta } = params
          this.thought(id, index, this.piece(`${id} summary ${index}`, delta))
        }
        return true
      case "item/reasoning/textDelta":
        if (isDelta(params) && contentIndex(params)) {
          const { itemId: id, contentIndex: index, delta } = params
          // The same thought in full. Show it only where there is no summary.
          if (!this.streamed.has(`${id} summary 0`))
            this.thought(id, index, this.piece(`${id} content ${index}`, delta))
        }
        return true
      case "turn/plan/updated":
        if (isPlan(params))
          this.update({
            sessionUpdate: "plan_update",
            plan: {
              type: "items",
              planId: PlanId.make("todos"),
              entries: params.plan.map(({ step, status }) => ({
                content: step,
                status: status === "inProgress" ? "in_progress" : status,
                priority: "medium"
              }))
            }
          })
        return true
      case "thread/tokenUsage/updated":
        if (isUsage(params)) {
          const { last, modelContextWindow: size } = params.tokenUsage
          this.update({
            sessionUpdate: "usage_update",
            used: last.totalTokens,
            ...(size ? { size } : {})
          })
        }
        return true
      case "model/rerouted":
        if (isReroute(params))
          this.notice("warning", `Codex used ${params.toModel} instead of ${params.fromModel}`)
        return true
      // Never expected, since the reviewer is the user. If the engineer's
      // settings bring it back, for a ChatGPT app for example, say so.
      case "item/autoApprovalReview/started":
        this.notice("warning", "Codex's automatic reviewer is deciding an approval instead of you")
        return true
      default:
        return false
    }
  }

  private itemStarted(source: Item) {
    const call = toolCall(this.cwd, source)
    if (!call) return
    this.tools.set(source.id, source)
    this.update({ sessionUpdate: "tool_call_update", ...call, status: "in_progress" })
  }

  private itemCompleted(source: Item) {
    const { id } = source
    switch (source.type) {
      case "agentMessage":
        return this.text("message", id, this.rest(id, source.text))
      case "reasoning": {
        const full = this.streamed.has(`${id} content 0`) || !source.summary.length
        const [name, parts] = full ? ["content", source.content] : ["summary", source.summary]
        for (const [index, text] of parts.entries())
          this.thought(id, index, this.rest(`${id} ${name} ${index}`, text))
        return
      }
      case "plan":
        return this.update({
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: PlanId.make("plan"), content: source.text }
        })
    }
    this.tools.delete(id)
    const call = toolCall(this.cwd, source)
    if (!call) return
    const done = source.type === "webSearch" || source.status === "completed"
    const end = (how: Pick<ToolCallUpdate, "rawOutput" | "content"> = {}) =>
      this.update({
        sessionUpdate: "tool_call_update",
        ...call,
        status: done ? "completed" : "failed",
        ...how
      })
    switch (source.type) {
      case "commandExecution": {
        const output = source.aggregatedOutput ?? ""
        const rest = this.rest(id, output)
        this.text("output", id, rest)
        return end({
          ...(typeof source.exitCode === "number"
            ? { rawOutput: { exitCode: source.exitCode } }
            : {}),
          // Codex does not stream what a command prints right at its start,
          // and shortens long output. So put the whole in place of the pieces.
          ...(rest === undefined
            ? { content: [{ type: "content", content: { type: "text", text: output } }] }
            : {})
        })
      }
      case "fileChange": {
        end()
        const [first, ...others] = fileChanges(this.cwd, source)
        if (done && first)
          this.update({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: call.toolCallId,
            content: diffContent([first, ...others])
          })
        return
      }
      case "mcpToolCall": {
        const parts = source.result?.content ?? []
        const output =
          source.error?.message ?? parts.flatMap((p) => (isText(p) ? [p.text] : [])).join("\n")
        end({ rawOutput: output })
        return this.text("output", id, output)
      }
      case "webSearch":
        return end()
    }
  }

  /** A running tool call as it is shown with a permission request. */
  proposed(id: string): ToolCallUpdate | undefined {
    const source = this.tools.get(id)
    const call = source && toolCall(this.cwd, source)
    if (!call || source.type !== "fileChange") return call
    const [first, ...others] = fileChanges(this.cwd, source)
    return first ? { ...call, content: [diffContent([first, ...others])] } : call
  }

  /** How a turn ended, as Codex tells it. */
  finish({ status, error }: typeof Turn.Type): TurnEnded {
    if (status === "completed") return { type: "turn_ended", stopReason: "end_turn" }
    if (status === "interrupted") return { type: "turn_ended", stopReason: "cancelled" }
    const info = error?.codexErrorInfo
    const message = error?.message || "Codex failed to complete the turn."
    const stopReason = typeof info === "string" ? stopReasons[info] : undefined
    if (stopReason) {
      this.notice("warning", "Codex stopped", message)
      return { type: "turn_ended", stopReason }
    }
    return {
      type: "turn_ended",
      stopReason: "error",
      error: { code: httpStatus(info) ?? 1, message }
    }
  }

  /** Called once as each turn ends, whatever ended it. */
  endTurn(stopReason: TurnEnded["stopReason"]) {
    for (const [id, { type }] of this.tools) {
      // Codex leaves a command running that outlives its turn, such as a
      // server. Nothing about it is reported after the turn (decision 0007).
      const left = type === "commandExecution" && stopReason === "end_turn"
      if (left) this.text("output", id, "[Still running in the background when the turn ended.]\n")
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make(id),
        status: left ? "completed" : stopReason === "cancelled" ? "cancelled" : "failed"
      })
      this.abandoned.add(id)
    }
    this.tools.clear()
    this.streamed.clear()
    this.parts.clear()
  }
}
