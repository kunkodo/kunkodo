import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import {
  PlanId,
  ToolCallId,
  type PermissionOutcome,
  type PermissionRequest
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import type { DriverEvent } from "../AgentDriver.ts"
import { toolCall } from "./ClaudeMessages.ts"
import { type NativeIds, ownId } from "./NativeIds.ts"

const allowRules = Schema.is(
  Schema.Array(
    Schema.Struct({
      toolName: Schema.NonEmptyString,
      ruleContent: Schema.optionalKey(Schema.String)
    })
  )
)
const object = Schema.is(Schema.JsonObject)
/**
 * Whether a rule is about some calls of its tool, and not all of them: for the
 * CLI, `Bash`, `Bash(*)` and `Bash(:*)` are the same, and `Read(//**)` is every
 * file.
 */
const isSpecific = ({ ruleContent = "" }: { readonly ruleContent?: string | undefined }) =>
  /[\p{L}\p{N}]/u.test(ruleContent.replace(/^domain:/, ""))
const rules = (updates: PermissionUpdate[]) =>
  updates
    .flatMap((update) => ("rules" in update ? update.rules : []))
    .map((rule) => rule.toolName + (rule.ruleContent ? `(${rule.ruleContent})` : ""))
    .join(", ")
// The SDK passes these on without saying so in its types.
const inPersonOnly = Schema.is(Schema.Struct({ requiresUserInteraction: Schema.Literal(true) }))
const askOnly = ["serverPolicyAskOnly", "planFloorAskOnly", "checkedCallAskOnly"]
const grantsMayAnswer = (options: Parameters<CanUseTool>[2]) =>
  !options.suppressAlwaysAllowRule &&
  !options.autoModeUnchecked &&
  !Object.entries(options).some(([name, value]) => askOnly.includes(name) && value === true)
const deny = (message: string): PermissionResult => ({ behavior: "deny", message })

export class ClaudePermissions {
  private readonly pending = new Map<string, () => void>()
  private readonly ids: NativeIds
  private readonly emit: (event: DriverEvent) => void

  constructor(ids: NativeIds, emit: (event: DriverEvent) => void) {
    this.ids = ids
    this.emit = emit
  }

  withdraw() {
    for (const cancel of this.pending.values()) cancel()
  }

  readonly ask: CanUseTool = async (name, raw, options) => {
    const { signal, toolUseID, suggestions } = options
    if (!toolUseID || signal.aborted || !object(raw)) return deny("Request cancelled.")
    // Only what is shown changes. The call itself runs with its own input.
    const input = this.ids.json(raw)
    if (!object(input)) return deny("Request cancelled.")
    const shown = this.ids.text(name)
    if (name === "ExitPlanMode") {
      if (typeof input.plan === "string" && input.plan)
        this.emit({
          type: "update",
          update: {
            sessionUpdate: "plan_update",
            plan: { type: "markdown", planId: PlanId.make("plan"), content: input.plan }
          }
        })
      return deny(
        "Kunkodo has shown this plan to the user. It is not approved yet, and you cannot " +
          "leave plan mode yourself: the user does that. End your turn now."
      )
    }
    if (name === "AskUserQuestion")
      return deny("Kunkodo cannot show questions here. Ask the user in your reply instead.")
    // The CLI says this when its own window is the only place to answer: the
    // request needs an answer, or shows a disclosure, that has no place here.
    if (inPersonOnly(options)) {
      this.emit({
        type: "update",
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "A tool call was refused",
          description:
            "Claude Code accepts an answer to this one only in its own window, from you in person. To allow it, do this step in Claude Code in a terminal."
        }
      })
      return deny(
        "Only the user in person can allow this, in Claude Code's own window, and this session " +
          "has none. Do not try again. Tell the user what you wanted to do."
      )
    }
    const id = ToolCallId.make(ownId(toolUseID))
    // The CLI may mix a specific allow rule with a directory grant and a
    // mode switch. Only the allow rule authorizes this particular tool. One for
    // the whole tool would also allow calls that look nothing like this one.
    const updates: PermissionUpdate[] = []
    if (grantsMayAnswer(options)) {
      for (const s of suggestions ?? []) {
        if (
          s.type === "addRules" &&
          s.behavior === "allow" &&
          allowRules(s.rules) &&
          s.rules.length &&
          s.rules.every((r) => r.toolName === name && isSpecific(r))
        ) {
          // Nothing but what the option names.
          const { type, behavior } = s
          const granted = s.rules.map(({ toolName, ruleContent = "" }) => ({
            toolName,
            ruleContent
          }))
          updates.push({ type, behavior, rules: granted, destination: "session" })
        }
      }
    }
    const choices: PermissionRequest["options"] = [
      { optionId: "reject_once", kind: "reject_once", name: "Reject" },
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      ...(updates.length
        ? [
            {
              optionId: "allow_always",
              kind: "allow_always" as const,
              // Say what is granted: the rule can cover more than this call.
              name: `Allow ${this.ids.text(rules(updates))} for this session`
            }
          ]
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
      const title = options.title || "Allow " + shown + "?"
      this.emit({
        type: "permission_requested",
        title: this.ids.text(title),
        ...(description ? { description: this.ids.text(description) } : {}),
        subject: {
          type: "tool_call",
          toolCall: { ...toolCall(id, shown, input), status: "paused" }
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
