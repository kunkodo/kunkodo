import {
  ToolCallId,
  type PermissionOutcome,
  type PermissionRequest,
  type ToolCallUpdate
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { isDeepStrictEqual } from "node:util"
import type { DriverEvent } from "../AgentDriver.ts"
import { kunkodoApproval, kunkodoServer } from "../AgentMcp.ts"
import { type CodexMessages, shownCommand } from "./CodexMessages.ts"
import type { RpcId } from "./CodexRpc.ts"
import type { NativeIds } from "./NativeIds.ts"
import { questionsFor } from "./Questions.ts"

// Codex 0.177.4 sets isOther on every agent question
// (request_user_input_spec.rs). Two prompts of its own use this same method
// with isOther false: its fallback MCP tool approvals, used only when
// `features.tool_call_mcp_elicitation` is off (mcp_tool_call.rs), and "Install
// MCP servers?", whose answer writes to the engineer's global Codex config
// (mcp_skill_dependencies.rs). Never present one of those as a question: an
// answer to a question must never grant a tool or install anything. Decline
// secrets too, since answers go into the transcript.
const isAnyUserInput = Schema.is(
  Schema.Struct({
    questions: Schema.NonEmptyArray(
      Schema.Struct({ isOther: Schema.Boolean, isSecret: Schema.Boolean })
    )
  })
)
const isUserInput = Schema.is(
  Schema.Struct({
    itemId: Schema.NonEmptyString,
    questions: Schema.NonEmptyArray(
      Schema.Struct({
        id: Schema.NonEmptyString,
        question: Schema.NonEmptyString,
        header: Schema.String,
        isOther: Schema.Literal(true),
        isSecret: Schema.Literal(false),
        options: Schema.NullOr(
          Schema.Array(Schema.Struct({ label: Schema.NonEmptyString, description: Schema.String }))
        )
      })
    )
  })
)

/** Why a request for user input was declined, for the engineer's notice. */
const declinedQuestions = (raw: Schema.Json) => {
  if (!isAnyUserInput(raw)) return "Codex asked questions that Kunkodo cannot read"
  if (raw.questions.some(({ isSecret }) => isSecret))
    return "Codex asked for a secret, which Kunkodo declined: answers are kept in the transcript"
  if (raw.questions.some(({ isOther }) => !isOther))
    return "Codex asked for an approval or an install as a question, which Kunkodo declined"
  return "Codex asked questions that Kunkodo cannot show"
}

const maybe = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const common = {
  itemId: Schema.NonEmptyString,
  approvalId: maybe(Schema.NonEmptyString),
  reason: maybe(Schema.String)
}
const isCommand = Schema.is(
  Schema.Struct({
    ...common,
    kind: maybe(Schema.String),
    command: maybe(Schema.String),
    cwd: maybe(Schema.String),
    networkApprovalContext: maybe(
      Schema.Struct({ host: Schema.NonEmptyString, protocol: Schema.String })
    ),
    additionalPermissions: maybe(Schema.Json)
  })
)
const isFileChange = Schema.is(Schema.Struct({ ...common, grantRoot: maybe(Schema.String) }))
const isOfItem = Schema.is(Schema.Struct({ itemId: Schema.NonEmptyString }))
const isElicitation = Schema.is(
  Schema.Struct({ serverName: Schema.String, message: maybe(Schema.String) })
)

// Codex asks for approval of an MCP tool through MCP's way of asking users.
const isToolApproval = Schema.is(
  Schema.Struct({
    mode: Schema.Literal("form"),
    serverName: Schema.NonEmptyString,
    _meta: Schema.Struct({
      codex_approval_kind: Schema.Literal("mcp_tool_call"),
      tool_name: Schema.NonEmptyString,
      persist: maybe(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      tool_params: maybe(Schema.Json)
    })
  })
)

/** A request that Codex waits on. */
interface Pending {
  readonly withdrawn: "permission_withdrawn" | "question_withdrawn"
  readonly toolCallId: ToolCallId
  readonly no: Schema.Json
}
interface Question {
  readonly title: string
  readonly description: string
  readonly toolCall: ToolCallUpdate
  /** What "allow always" covers. Left out when Codex would not keep it. */
  readonly always?: string
}
/** The answers to one kind of request, as Codex wants them. */
interface Answers {
  readonly once: Schema.Json
  readonly always: Schema.Json
  readonly no: Schema.Json
}
const decisions: Answers = {
  once: { decision: "accept" },
  always: { decision: "acceptForSession" },
  no: { decision: "decline" }
}
const elicited = (action: string, _meta: Schema.Json = null) => ({ action, content: null, _meta })
const elicitations: Answers = {
  once: elicited("accept"),
  always: elicited("accept", { persist: "session" }),
  no: elicited("decline")
}

/** Who is there to ask. */
export interface Audience {
  /** The user can be asked: the request belongs to their running turn. */
  readonly ask: boolean
  /** The user can be told: a turn of theirs runs, and it is of no other. */
  readonly tell: boolean
}

const says = (reason: string | null | undefined) =>
  reason?.trim() ? [`Codex says: "${reason.trim()}"`] : []
/** Whether a command makes git run the repository's hooks. */
const runsHooks = (command: string) =>
  /\bgit\b[^|;&]*\b(?:am|cherry-pick|commit|merge|pull|push|rebase|revert)\b/.test(command)
// One line, for a title: line breaks and tabs become spaces, but runs of spaces
// stay, since they can be part of a path or a command.
const line = (text: string) => {
  const flat = text.trim().replace(/[^\S ]+/g, " ")
  return flat.length > 100 ? flat.slice(0, 99) + "…" : flat
}

/**
 * Puts Codex's approval requests to the user, and turns down what Kunkodo
 * cannot show. No request is approved without an answer that says so. Codex
 * makes none for what the engineer's own rules and hooks already allow.
 */
export class CodexApprovals {
  private readonly pending = new Map<RpcId, Pending>()
  /** The MCP calls of this turn that the user was asked about. */
  private readonly mcpAsked = new Set<string>()
  private readonly ids: NativeIds
  private readonly messages: CodexMessages
  private readonly emit: (event: DriverEvent) => void
  private readonly respond: (id: RpcId, result: Schema.Json) => Effect.Effect<void>

  constructor(
    ids: NativeIds,
    messages: CodexMessages,
    emit: (event: DriverEvent) => void,
    respond: (id: RpcId, result: Schema.Json) => Effect.Effect<void>
  ) {
    this.ids = ids
    this.messages = messages
    this.emit = emit
    this.respond = respond
  }

  /** Deals with one request. Returns false for one it does not know. */
  receive(
    id: RpcId,
    method: string,
    raw: Schema.Json,
    { ask, tell }: Audience
  ): Effect.Effect<void> | false {
    const params = this.ids.json(raw)
    const declined = (title: string, description?: string) => {
      if (tell) this.messages.notice("warning", title, description)
    }
    if (isOfItem(params)) this.messages.userAsked(params.itemId)
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const question = this.command(params)
        if (ask && question) return this.ask(id, question, decisions)
        if (!question) declined("Kunkodo declined a command that it cannot ask you about")
        return this.respond(id, decisions.no)
      }
      case "item/fileChange/requestApproval": {
        const question = this.fileChange(params)
        if (ask && question) return this.ask(id, question, decisions)
        if (!question) declined("Kunkodo declined a file change that Codex did not show")
        return this.respond(id, decisions.no)
      }
      case "mcpServer/elicitation/request": {
        const question = this.mcpTool(params)
        if (ask && question) return this.ask(id, question, elicitations)
        const known = isElicitation(params) ? params : undefined
        declined(
          `Kunkodo declined a request from ${known ? `the MCP server ${known.serverName}` : "an MCP server"}`,
          known?.message ?? undefined
        )
        return this.respond(id, elicitations.no)
      }
      case "item/tool/requestUserInput":
        if (ask && this.questions(id, raw)) return Effect.void
        declined(declinedQuestions(raw))
        return this.respond(id, { answers: {} })
      // Kunkodo cannot ask about these. Each gets the answer that means no,
      // after which the turn goes on: more permissions are granted none (with
      // a notice, when the user's turn runs), and a dynamic tool call fails.
      case "item/permissions/requestApproval":
        declined("Codex asked for more permissions, and Kunkodo declined")
        return this.respond(id, { permissions: {}, scope: "turn" })
      case "item/tool/call":
        return this.respond(id, {
          success: false,
          contentItems: [{ type: "inputText", text: "Kunkodo does not have this tool." }]
        })
      default:
        return false
    }
  }

  private questions(id: RpcId, raw: Schema.Json) {
    if (!isUserInput(raw)) return false
    const batch = questionsFor(
      this.ids,
      raw.questions.map((q) => ({
        key: q.id,
        header: q.header,
        question: q.question,
        options: (q.options ?? []).map(({ label, description }) => ({ label, description })),
        multiSelect: false,
        allowOther: q.isOther
      }))
    )
    if (!batch) return false
    const toolCallId = ToolCallId.make(this.ids.text(raw.itemId))
    // A withdrawal names the item. Never let one cancel two batches.
    if (
      [...this.pending.values()].some(
        (p) => p.toolCallId === toolCallId && p.withdrawn === "question_withdrawn"
      )
    )
      return false
    const request: Pending = { toolCallId, no: { answers: {} }, withdrawn: "question_withdrawn" }
    this.pending.set(id, request)
    this.emit({
      type: "question_requested",
      toolCallId,
      questions: batch.questions,
      answer: (outcome) =>
        Effect.suspend(() => {
          if (this.pending.get(id) !== request) return Effect.void
          this.pending.delete(id)
          return this.respond(id, {
            answers: batch.answers(outcome, (answers) => ({ answers })) ?? {}
          })
        })
    })
    return true
  }

  private command(params: Schema.Json): Question | undefined {
    if (!isCommand(params)) return undefined
    const { itemId, kind, networkApprovalContext: network, command, cwd, reason } = params
    const input = kind === "writeStdin"
    // Asked about: a command (of kind "command", or of none), a connection,
    // and typing into a running command ("writeStdin"). Declined: any other
    // kind, such as one that only a person at Codex itself may approve or one
    // that a newer version adds, and a command that asks for more permissions
    // than it shows.
    if ((kind && kind !== "command" && !input) || params.additionalPermissions) return undefined
    const toolCallId = ToolCallId.make(itemId)
    if (network)
      return {
        title: `Connect to ${network.host}?`,
        description: says(reason).join("\n"),
        toolCall: {
          toolCallId,
          name: "network",
          kind: "fetch",
          title: `${network.protocol} ${network.host}`,
          rawInput: { ...network }
        },
        always: `connections to ${network.host}`
      }
    if (!command) return undefined
    const shown = shownCommand(command)
    return {
      title: input ? "Type into a running command?" : `Run ${line(shown)}?`,
      description: [
        ...says(reason),
        "If you allow it, it can run outside Codex's sandbox." +
          (runsHooks(shown) ? " So can this repository's git hooks, which it starts." : "")
      ].join("\n"),
      toolCall: {
        toolCallId,
        name: "shell",
        kind: "execute",
        title: shown,
        rawInput: { command, ...(cwd ? { cwd } : {}) }
      },
      ...(input ? {} : { always: "exactly this command" })
    }
  }

  private fileChange(params: Schema.Json): Question | undefined {
    if (!isFileChange(params)) return undefined
    // The request only names the change. Without having seen it, there is
    // nothing the user could decide on.
    const toolCall = this.messages.proposedEdit(params.itemId)
    if (!toolCall) return undefined
    const { reason, grantRoot } = params
    const files = line(toolCall.title ?? "files")
    return {
      title: `Edit ${files}?`,
      description: [
        ...says(reason),
        ...(grantRoot ? [`Codex wants to write in ${grantRoot}.`] : [])
      ].join("\n"),
      toolCall,
      // Codex keeps the files, not the change.
      always: `any later edit of ${files}`
    }
  }

  private mcpTool(params: Schema.Json): Question | undefined {
    if (!isToolApproval(params)) return undefined
    const { serverName: server, _meta: meta } = params
    const rawInput = meta.tool_params ?? null
    // The request does not name its call. An MCP server can also send one that
    // looks the same. So exactly one call has to be what it describes, and that
    // one is asked about once.
    const running = this.messages
      .mcpCalls(server, meta.tool_name)
      .filter(({ toolCallId }) => !this.mcpAsked.has(toolCallId))
    const [call, another] = running.filter((each) =>
      isDeepStrictEqual(each.rawInput ?? null, rawInput)
    )
    // It is asked about now, or one of these is turned down.
    for (const { toolCallId } of call && !another ? [call] : running)
      this.messages.userAsked(toolCallId)
    if (!call || another) return undefined
    this.mcpAsked.add(call.toolCallId)
    const toolCall = { ...call, rawInput }
    // One of Kunkodo's tools that write: asked in the same words as for Claude.
    const kunkodo = server === kunkodoServer ? kunkodoApproval(meta.tool_name, rawInput) : undefined
    return {
      title: kunkodo?.title ?? `Let ${line(server)} run ${line(meta.tool_name)}?`,
      description: kunkodo?.description ?? "MCP servers run outside Codex's sandbox.",
      toolCall,
      ...([meta.persist].flat().includes("session")
        ? { always: `later calls of ${line(server)}'s ${line(meta.tool_name)}` }
        : {})
    }
  }

  private ask(
    id: RpcId,
    { title, description, toolCall, always }: Question,
    answers: Answers
  ): Effect.Effect<void> {
    // One tool call can need several approvals, and a withdrawal names only the
    // tool call. So a second one at the same time gets an id of its own.
    const taken = [...this.pending.values()].some((p) => p.toolCallId === toolCall.toolCallId)
    const toolCallId = taken ? ToolCallId.make(`${toolCall.toolCallId}/${id}`) : toolCall.toolCallId
    const request: Pending = { toolCallId, no: answers.no, withdrawn: "permission_withdrawn" }
    this.pending.set(id, request)
    const options: PermissionRequest["options"] = [
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      ...(always
        ? [
            {
              optionId: "allow_always",
              kind: "allow_always" as const,
              name: `Allow ${always} for this session`
            }
          ]
        : [])
    ]
    const decide = (outcome: PermissionOutcome) => {
      if (outcome.outcome !== "selected") return answers.no
      if (outcome.optionId === "allow_once") return answers.once
      return outcome.optionId === "allow_always" && always ? answers.always : answers.no
    }
    this.emit({
      type: "permission_requested",
      title,
      ...(description ? { description } : {}),
      subject: { type: "tool_call", toolCall: { ...toolCall, toolCallId, status: "paused" } },
      options,
      answer: (outcome) =>
        Effect.suspend(() => {
          // Only this very request, and only while Codex still waits for it.
          if (this.pending.get(id) !== request) return Effect.void
          this.pending.delete(id)
          const decision = decide(outcome)
          if (decision === answers.always) this.messages.userGranted(toolCall.toolCallId)
          return this.respond(id, decision)
        })
    })
    return Effect.void
  }

  /** Codex no longer waits for this answer. */
  resolved(id: RpcId) {
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    this.emit({ type: request.withdrawn, toolCallId: request.toolCallId })
  }

  /** Turns down whatever is open, because its turn stops or has ended. */
  withdraw() {
    this.mcpAsked.clear()
    const open = [...this.pending]
    for (const [id] of open) this.resolved(id)
    return Effect.forEach(open, ([id, { no }]) => this.respond(id, no), { discard: true })
  }
}
