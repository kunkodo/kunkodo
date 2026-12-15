import {
  ToolCallId,
  type PermissionOutcome,
  type PermissionRequest,
  type ToolCallUpdate
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import type { DriverEvent } from "../AgentDriver.ts"
import { type CodexMessages, shownCommand } from "./CodexMessages.ts"
import type { RpcId } from "./CodexRpc.ts"
import type { NativeIds } from "./NativeIds.ts"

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
    )
  })
)
const isFileChange = Schema.is(Schema.Struct({ ...common, grantRoot: maybe(Schema.String) }))
const isElicitation = Schema.is(
  Schema.Struct({ serverName: Schema.String, message: maybe(Schema.String) })
)

type Decision = "accept" | "acceptForSession" | "decline"
interface Question {
  readonly title: string
  readonly description: string
  readonly toolCall: ToolCallUpdate
  /** What "allow always" covers. Left out when Codex would not keep it. */
  readonly always?: string
}

const line = (text: string) => {
  const flat = text.trim().replace(/\s+/g, " ")
  return flat.length > 100 ? flat.slice(0, 99) + "…" : flat
}

/**
 * Puts Codex's approval requests to the user, and turns down what Kunkodo
 * cannot show. Nothing is approved without an answer that says so.
 */
export class CodexApprovals {
  private readonly pending = new Map<RpcId, ToolCallId>()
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

  /**
   * Deals with one request. `running` says whether a user is waiting for this
   * turn. Returns false for a request it does not know.
   */
  receive(
    id: RpcId,
    method: string,
    raw: Schema.Json,
    running: boolean
  ): Effect.Effect<void> | false {
    const params = this.ids.json(raw)
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval": {
        const question =
          method === "item/fileChange/requestApproval"
            ? this.fileChange(params)
            : this.command(params)
        if (!running || !question) return this.respond(id, { decision: "decline" })
        this.ask(id, question)
        return Effect.void
      }
      // No client can answer these yet. Each has an answer that means no, after
      // which the turn goes on.
      case "item/permissions/requestApproval":
        this.refused(running, "Codex asked for more permissions, and Kunkodo declined")
        return this.respond(id, { permissions: {}, scope: "turn" })
      case "mcpServer/elicitation/request": {
        const known = isElicitation(params) ? params : undefined
        this.refused(
          running,
          `Kunkodo declined a request from ${known ? `the MCP server ${known.serverName}` : "an MCP server"}`,
          known?.message ?? undefined
        )
        return this.respond(id, { action: "decline", content: null, _meta: null })
      }
      case "item/tool/requestUserInput":
        this.refused(running, "Codex asked questions that Kunkodo cannot show")
        return this.respond(id, { answers: {} })
      case "item/tool/call":
        return this.respond(id, {
          success: false,
          contentItems: [{ type: "inputText", text: "Kunkodo does not have this tool." }]
        })
      default:
        return false
    }
  }

  private refused(running: boolean, title: string, description?: string) {
    if (running) this.messages.notice("warning", title, description)
  }

  private command(params: Schema.Json): Question | undefined {
    if (!isCommand(params)) return undefined
    const { itemId, kind, networkApprovalContext: network, command, cwd, reason } = params
    const input = kind === "writeStdin"
    // A newer version can ask for something these fields do not describe, so
    // it cannot be put to the user.
    if (kind && kind !== "command" && !input) return undefined
    const toolCallId = ToolCallId.make(itemId)
    if (network)
      return {
        title: `Connect to ${network.host}?`,
        description: reason ?? "",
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
      description: [reason, "If you allow it, it can run outside Codex's sandbox."]
        .filter(Boolean)
        .join("\n"),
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
    const toolCall = this.messages.proposed(params.itemId)
    if (!toolCall?.content) return undefined
    const { reason, grantRoot } = params
    return {
      title: `Edit ${line(toolCall.title ?? "files")}?`,
      description: [reason, grantRoot ? `Codex wants to write in ${grantRoot}.` : undefined]
        .filter(Boolean)
        .join("\n"),
      toolCall,
      always: "more changes to these files"
    }
  }

  private ask(id: RpcId, { title, description, toolCall, always }: Question) {
    // One tool call can need several approvals, and a withdrawal names only the
    // tool call. So a second one at the same time gets an id of its own.
    const taken = [...this.pending.values()].includes(toolCall.toolCallId)
    const toolCallId = taken ? ToolCallId.make(`${toolCall.toolCallId}/${id}`) : toolCall.toolCallId
    this.pending.set(id, toolCallId)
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
    const decide = (outcome: PermissionOutcome): Decision => {
      if (outcome.outcome !== "selected") return "decline"
      if (outcome.optionId === "allow_once") return "accept"
      return outcome.optionId === "allow_always" && always ? "acceptForSession" : "decline"
    }
    this.emit({
      type: "permission_requested",
      title,
      ...(description ? { description } : {}),
      subject: { type: "tool_call", toolCall: { ...toolCall, toolCallId, status: "paused" } },
      options,
      answer: (outcome) =>
        Effect.suspend(() =>
          this.pending.delete(id) ? this.respond(id, { decision: decide(outcome) }) : Effect.void
        )
    })
  }

  /** Codex no longer waits for this answer. */
  resolved(id: RpcId) {
    const toolCallId = this.pending.get(id)
    if (!this.pending.delete(id) || !toolCallId) return
    this.emit({ type: "permission_withdrawn", toolCallId })
  }

  /** Turns down whatever is open, because its turn stops or has ended. */
  withdraw() {
    const open = [...this.pending.keys()]
    for (const id of open) this.resolved(id)
    return Effect.forEach(open, (id) => this.respond(id, { decision: "decline" }), {
      discard: true
    })
  }
}
