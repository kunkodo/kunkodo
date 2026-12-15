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
type ToolItem = Exclude<Item, { type: "agentMessage" | "reasoning" | "plan" }>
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
const isHook = Schema.is(
  Schema.Struct({ run: Schema.Struct({ eventName: Schema.String, status: Schema.String }) })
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

const changeOf = (
  path: string,
  target: string | null | undefined,
  cwd: string
): FileChange["change"] =>
  target
    ? { path: resolve(cwd, target), operation: "move", oldPath: path }
    : { path, operation: "modify" }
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
    // Without a hunk the change is not known, unless the file only moves.
    if (!body && (text || !target)) return { change: changeOf(path, target, cwd) }
    const hunks = body && !body.endsWith("\n") ? body + "\n" : body
    return { change: changeOf(path, target, cwd), hunks }
  })

/** What Codex wants to do or did, without how it went. */
function toolCall(cwd: string, source: ToolItem): ToolCallUpdate
function toolCall(cwd: string, source: Item): ToolCallUpdate | undefined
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
const stopReasons: Record<string, readonly ["max_tokens" | "refusal", string]> = {
  contextWindowExceeded: ["max_tokens", "The conversation no longer fits the model"],
  cyberPolicy: ["refusal", "Codex's model provider refused this request under its policies"],
  bioPolicy: ["refusal", "Codex's model provider refused this request under its policies"],
  misalignmentPolicyViolation: ["refusal", "Codex's model provider stopped this turn"]
}
// Codex's own error text can name the account, its project or a key. So the
// user gets one of these, and the text only goes to the local debug log.
const login = "Codex is logged out or its login has expired. Run `codex login`."
const usage = "Codex has reached its usage limit."
const network = "Codex could not reach its model provider, or lost the connection."
const refused = "Codex's model provider did not accept the request."
const other = "Codex failed to complete the turn."
const failures: Record<string, string> = {
  unauthorized: login,
  usageLimitExceeded: usage,
  rateLimitExceeded: usage,
  sessionBudgetExceeded: usage,
  apiKeySpendLimitExceeded: usage,
  projectSpendLimitExceeded: usage,
  organizationSpendLimitExceeded: usage,
  httpConnectionFailed: network,
  responseStreamConnectionFailed: network,
  responseStreamDisconnected: network,
  responseTooManyFailedAttempts: network,
  internalServerError: network,
  serverOverloaded: network,
  badRequest: refused,
  modelNotFound: refused
}
const byStatus: Record<number, string> = { 401: login, 403: refused, 429: usage }
const withHttpStatus = Schema.is(
  Schema.Record(Schema.String, Schema.Struct({ httpStatusCode: maybe(Schema.Int) }))
)
function failure(info: unknown) {
  if (typeof info === "string") return { code: 1, message: failures[info] ?? other }
  const [kind, detail] = (withHttpStatus(info) ? Object.entries(info)[0] : undefined) ?? []
  const status = detail?.httpStatusCode ?? undefined
  const known = kind === undefined ? undefined : failures[kind]
  return {
    code: status ?? 1,
    message: (status === undefined ? undefined : byStatus[status]) ?? known ?? other
  }
}

/** A text that arrives in pieces. */
interface Streamed {
  sent: string
  /** An end that could be the start of a native id. */
  held: string
  readonly send: (text: string) => void
}
/**
 * The held back end of a text that goes on no further. A few characters are
 * chance. More can only be the id, cut off.
 */
const released = (held: string) => (held.length > 8 ? "[session]" : held)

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
  private readonly streamed = new Map<string, Streamed>()
  private readonly parts = new Set<string>()
  /** Commands that were still running when their turn ended or was cancelled. */
  private readonly stopped = new Map<string, "cancelled" | "ended">()
  /** A hook was asked about an approval, and nobody has asked the user yet. */
  private hookAsked = false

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

  private text(kind: "message" | "thought" | "output", id: string, text: string) {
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

  /** Sends the next piece of a text, without an end that could start a native id. */
  private piece(key: string, value: string, send: Streamed["send"]) {
    const text = this.streamed.get(key) ?? { sent: "", held: "", send }
    this.streamed.set(key, text)
    const [safe, held] = this.ids.stream(text.held + value)
    text.sent += safe
    text.held = held
    send(safe)
  }

  /**
   * Sends what is left of a text that is now complete. Returns the whole text
   * when its beginning was never streamed, and so is missing.
   */
  private finishText(key: string, whole: string, send: Streamed["send"]): string | undefined {
    const { sent, held } = this.streamed.get(key) ?? { sent: "", held: "" }
    this.streamed.delete(key)
    if (whole.startsWith(sent)) {
      send(whole.slice(sent.length))
      return undefined
    }
    send(released(held))
    if (whole.endsWith(sent + held)) return whole
    // The whole can be a shortened copy, so take only its beginning from it.
    const missing = whole.indexOf(sent.slice(0, 200))
    return missing > 0 ? whole.slice(0, missing) + sent + released(held) : undefined
  }

  private readonly message = (id: string) => (text: string) => this.text("message", id, text)
  private readonly output = (id: string) => (text: string) => this.text("output", id, text)
  /** Reasoning comes in parts, which are paragraphs of one thought. */
  private readonly thought = (id: string, index: number) => (text: string) => {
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
        if (isItem(params)) this.itemCompleted(params.item)
        return true
      case "item/agentMessage/delta":
        if (isDelta(params)) this.piece(params.itemId, params.delta, this.message(params.itemId))
        return true
      case "item/commandExecution/outputDelta":
        if (isDelta(params)) this.piece(params.itemId, params.delta, this.output(params.itemId))
        return true
      case "item/reasoning/summaryTextDelta":
        if (isDelta(params) && summaryIndex(params)) {
          const { itemId: id, summaryIndex: index, delta } = params
          this.piece(`${id} summary ${index}`, delta, this.thought(id, index))
        }
        return true
      case "item/reasoning/textDelta":
        if (isDelta(params) && contentIndex(params)) {
          const { itemId: id, contentIndex: index, delta } = params
          // The same thought in full. Show it only where there is no summary.
          if (!this.streamed.has(`${id} summary 0`))
            this.piece(`${id} content ${index}`, delta, this.thought(id, index))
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
      // The engineer's own Codex settings can let others approve: rules, hooks
      // and, for a ChatGPT app, the automatic reviewer. That is their choice.
      // Codex reports the last two, so the transcript can say it.
      case "hook/completed":
        if (isHook(params) && params.run.eventName === "permissionRequest") this.hookAsked = true
        return true
      case "item/autoApprovalReview/started":
        this.notice("warning", "Codex's automatic reviewer is deciding an approval instead of you")
        return true
      default:
        return false
    }
  }

  /** The user is asked about a tool call, so no hook has answered for them. */
  userAsked() {
    this.hookAsked = false
  }
  private answeredByHook() {
    if (!this.hookAsked) return
    this.hookAsked = false
    this.notice("info", "A hook in your Codex settings answered an approval request for you")
  }

  private itemStarted(source: Item) {
    const call = toolCall(this.cwd, source)
    if (!call) return
    this.answeredByHook()
    this.tools.set(source.id, source)
    this.update({ sessionUpdate: "tool_call_update", ...call, status: "in_progress" })
  }

  private itemCompleted(source: Item) {
    const { id } = source
    switch (source.type) {
      case "agentMessage":
        this.finishText(id, source.text, this.message(id))
        return
      case "reasoning": {
        const full = this.streamed.has(`${id} content 0`) || !source.summary.length
        const [name, parts] = full ? ["content", source.content] : ["summary", source.summary]
        for (const [index, text] of parts.entries())
          this.finishText(`${id} ${name} ${index}`, text, this.thought(id, index))
        return
      }
      case "plan":
        return this.update({
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: PlanId.make("plan"), content: source.text }
        })
    }
    const call = toolCall(this.cwd, source)
    if (!call) return
    this.answeredByHook()
    this.tools.delete(id)
    const done = source.type === "webSearch" || source.status === "completed"
    const end = (how: Pick<ToolCallUpdate, "rawOutput" | "content"> = {}) =>
      this.update({
        sessionUpdate: "tool_call_update",
        ...call,
        status: done ? "completed" : this.stopped.has(id) ? "cancelled" : "failed",
        ...how
      })
    switch (source.type) {
      case "commandExecution": {
        const whole = this.finishText(id, source.aggregatedOutput ?? "", this.output(id))
        const note =
          !done && this.stopped.get(id) === "ended"
            ? "\n[Stopped, because it was still running when the turn ended.]\n"
            : ""
        if (whole === undefined) this.text("output", id, note)
        return end({
          ...(typeof source.exitCode === "number"
            ? { rawOutput: { exitCode: source.exitCode } }
            : {}),
          // Codex does not stream what a command prints right at its start. So
          // put the output with its beginning in place of the pieces.
          ...(whole === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: whole + note } }] })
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

  /**
   * A file change as it is shown with a permission request. Undefined unless
   * all of it is known.
   */
  proposedEdit(id: string): ToolCallUpdate | undefined {
    const source = this.tools.get(id)
    if (source?.type !== "fileChange") return undefined
    const [first, ...others] = fileChanges(this.cwd, source)
    const diff = first && diffContent([first, ...others])
    return diff?.patch ? { ...toolCall(this.cwd, source), content: [diff] } : undefined
  }

  /** The running calls of an MCP server's tool, oldest first. */
  mcpCalls(server: string, tool: string): ToolCallUpdate[] {
    return [...this.tools.values()].flatMap((source) =>
      source.type === "mcpToolCall" && source.server === server && source.tool === tool
        ? [toolCall(this.cwd, source)]
        : []
    )
  }

  /** How a turn ended, as Codex tells it. */
  finish({ status, error }: typeof Turn.Type): TurnEnded {
    if (status === "completed") return { type: "turn_ended", stopReason: "end_turn" }
    if (status === "interrupted") return { type: "turn_ended", stopReason: "cancelled" }
    const info = error?.codexErrorInfo
    const known = typeof info === "string" ? stopReasons[info] : undefined
    if (known) {
      const [stopReason, why] = known
      this.notice("warning", why)
      return { type: "turn_ended", stopReason }
    }
    return { type: "turn_ended", stopReason: "error", error: failure(info) }
  }

  /** Commands that run now will be stopped, because their turn is over. */
  stopCommands(why: "cancelled" | "ended") {
    for (const [id, { type }] of this.tools)
      if (type === "commandExecution") this.stopped.set(id, why)
  }
  /** Whether Codex has yet to report the end of a command. */
  commandRuns() {
    return [...this.tools.values()].some(({ type }) => type === "commandExecution")
  }

  /** Called once as each turn ends, whatever ended it. */
  endTurn(cancelled: boolean) {
    for (const { send, held } of this.streamed.values()) send(released(held))
    for (const id of this.tools.keys())
      this.update({
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make(id),
        status: cancelled ? "cancelled" : "failed"
      })
    this.tools.clear()
    this.streamed.clear()
    this.parts.clear()
    this.stopped.clear()
    this.hookAsked = false
  }
}
