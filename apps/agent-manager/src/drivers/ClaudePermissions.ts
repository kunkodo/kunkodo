import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import { ToolCallId, type PermissionOutcome, type PermissionRequest } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import type { DriverEvent } from "../AgentDriver.ts"
import { toolCall } from "./ClaudeMessages.ts"

const allowRules = Schema.is(
  Schema.Array(
    Schema.Struct({
      toolName: Schema.NonEmptyString,
      ruleContent: Schema.optionalKey(Schema.String)
    })
  )
)
const deny = (message: string): PermissionResult => ({ behavior: "deny", message })

export class ClaudePermissions {
  private readonly pending = new Map<string, () => void>()
  private readonly emit: (event: DriverEvent) => void

  constructor(emit: (event: DriverEvent) => void) {
    this.emit = emit
  }

  withdraw() {
    for (const cancel of this.pending.values()) cancel()
  }

  readonly ask: CanUseTool = async (name, input, options) => {
    const { signal, toolUseID, suggestions } = options
    if (!toolUseID || signal.aborted || !Schema.is(Schema.JsonObject)(input))
      return deny("Request cancelled.")
    if (name === "AskUserQuestion" || name === "ExitPlanMode") {
      return deny(
        "Kunkodo cannot collect interactive answers or approve a plan here. Ask the user in your reply."
      )
    }
    const id = ToolCallId.make(toolUseID)
    // The CLI may mix a specific allow rule with a directory grant and a
    // mode switch. Only the allow rule authorizes this particular tool.
    const updates: PermissionUpdate[] = []
    if (!options.suppressAlwaysAllowRule && !options.autoModeUnchecked) {
      for (const s of suggestions ?? []) {
        if (
          s.type === "addRules" &&
          s.behavior === "allow" &&
          allowRules(s.rules) &&
          s.rules.length &&
          s.rules.every((r) => r.toolName === name)
        ) {
          updates.push({ ...s, destination: "session" })
        }
      }
    }
    const choices: PermissionRequest["options"] = [
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      ...(updates.length
        ? [{ optionId: "allow_always", kind: "allow_always" as const, name: "Allow for session" }]
        : [])
    ]
    this.pending.get(id)?.()
    return new Promise<PermissionResult>((resolve) => {
      const finish = (result: PermissionResult) => {
        if (this.pending.get(id) !== cancel) return
        this.pending.delete(id)
        signal.removeEventListener("abort", cancel)
        resolve(result)
      }
      const cancel = () => {
        finish(deny("Request cancelled."))
        this.emit({ type: "permission_withdrawn", toolCallId: id })
      }
      this.pending.set(id, cancel)
      signal.addEventListener("abort", cancel, { once: true })
      const description = options.description ?? options.decisionReason
      this.emit({
        type: "permission_requested",
        title: options.title || "Allow " + name + "?",
        ...(description ? { description } : {}),
        subject: {
          type: "tool_call",
          toolCall: { ...toolCall(id, name, input), status: "paused" }
        },
        options: choices,
        answer: (outcome: PermissionOutcome) =>
          Effect.sync(() => {
            if (outcome.outcome === "selected") {
              if (outcome.optionId === "allow_once") return finish({ behavior: "allow" })
              if (outcome.optionId === "allow_always" && updates.length)
                return finish({ behavior: "allow", updatedPermissions: updates })
            }
            finish(deny("The user declined this tool call."))
          })
      })
    })
  }
}
