import type { CanUseTool, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import {
  QuestionOption,
  PlanId,
  ToolCallId,
  type PermissionRequest,
  type ToolCallUpdate
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import type { DriverEvent } from "../AgentDriver.ts"
import { kunkodoApproval, kunkodoServer } from "../AgentMcp.ts"
import { toolCall } from "./ClaudeMessages.ts"
import { type NativeIds, ownId } from "./NativeIds.ts"
import { questionsFor } from "./Questions.ts"

const asksQuestions = Schema.is(
  Schema.Struct({
    questions: Schema.NonEmptyArray(
      Schema.Struct({
        header: Schema.String,
        question: Schema.NonEmptyString,
        options: Schema.NonEmptyArray(QuestionOption),
        multiSelect: Schema.optionalKey(Schema.Boolean)
      })
    )
  })
)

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
const refusedByCheck = Schema.is(
  Schema.Struct({ decisionReasonType: Schema.Literal("classifier") })
)
const askOnly = ["serverPolicyAskOnly", "planFloorAskOnly", "checkedCallAskOnly"]
type AskOptions = Parameters<CanUseTool>[2]
const grantsMayAnswer = (options: AskOptions) =>
  !inPersonOnly(options) &&
  !options.suppressAlwaysAllowRule &&
  !options.autoModeUnchecked &&
  !Object.entries(options).some(([name, value]) => askOnly.includes(name) && value === true)
const deny = (message: string): PermissionResult => ({ behavior: "deny", message })

type Option = PermissionRequest["options"][number]
/** What approving a plan can lead to: each choice names the mode that follows. */
const approvals = {
  default: { kind: "allow_once", name: "Approve, and ask before edits and commands" },
  acceptEdits: { kind: "allow_always", name: "Approve, and accept edits" },
  auto: { kind: "allow_always", name: "Approve, and let Claude decide what needs approval" },
  bypassPermissions: { kind: "allow_always", name: "Approve, and go back to full access" }
} as const
export type ModeAfterPlan = keyof typeof approvals
export interface Plans {
  /** The modes that can follow a plan just now. */
  readonly modes: () => ReadonlyArray<ModeAfterPlan>
  /**
   * The user chose this one. `give` gives the approval to the CLI. It returns
   * false when nobody waits for that any more.
   */
  readonly approve: (
    mode: ModeAfterPlan,
    toolUseID: string,
    give: () => boolean
  ) => Effect.Effect<void>
}

const kunkodoPrefix = `mcp__${kunkodoServer}__`

export class ClaudePermissions {
  private readonly pending = new Map<string, () => void>()
  private readonly ids: NativeIds
  private readonly emit: (event: DriverEvent) => void
  private readonly plans: Plans
  private readonly denied: (id: ToolCallId) => void

  constructor(
    ids: NativeIds,
    emit: (event: DriverEvent) => void,
    plans: Plans,
    denied: (id: ToolCallId) => void = () => {}
  ) {
    this.ids = ids
    this.emit = emit
    this.plans = plans
    this.denied = denied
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
    const id = ToolCallId.make(ownId(toolUseID))
    if (name === "ExitPlanMode") return this.plan(id, shown, input, options)
    if (name === "AskUserQuestion") {
      const batch =
        asksQuestions(raw) &&
        questionsFor(
          this.ids,
          raw.questions.map((q) => ({
            ...q,
            key: q.question,
            multiSelect: q.multiSelect ?? false,
            allowOther: true
          }))
        )
      if (!batch) {
        this.emit({
          type: "update",
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: "Claude asked questions that Kunkodo cannot show"
          }
        })
        return deny("Ask the user in your reply instead.")
      }
      return this.wait(id, signal, "question_withdrawn", (finish) => {
        this.emit({
          type: "question_requested",
          toolCallId: id,
          questions: batch.questions,
          answer: (outcome) =>
            Effect.sync(() => {
              const answers = batch.answers(outcome, (labels) => labels.join(", "))
              finish(
                answers
                  ? { behavior: "allow", updatedInput: { ...raw, answers } }
                  : deny("Request cancelled.")
              )
            })
        })
      })
    }
    // The CLI says this when its own window is the only place to answer: the
    // request needs an answer, or shows a disclosure, that has no place here. It
    // also says it of a call that its check in `auto` refused and left to a
    // person. Here that is the user, who answers each request in person.
    const refused = refusedByCheck(options)
    if (inPersonOnly(options) && !refused) {
      if (name === "Bash") this.denied(id)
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
    // One of Kunkodo's tools that write: asked in the same words as for Codex.
    const kunkodo = name.startsWith(kunkodoPrefix)
      ? kunkodoApproval(name.slice(kunkodoPrefix.length), input)
      : undefined
    const { decisionReason: why } = options
    const description = kunkodo?.description ?? options.description
    // In `auto`, why the user is asked after all.
    const asksNow = options.autoModeUnchecked
      ? "Claude's automatic check could not look at this call, so it is for you to decide."
      : refused
        ? why
        : undefined
    const about = asksNow
      ? [description, asksNow].filter(Boolean).join("\n\n")
      : (description ?? why)
    return this.request(
      {
        title: this.ids.text(kunkodo?.title ?? (options.title || "Allow " + shown + "?")),
        ...(about ? { description: this.ids.text(about) } : {}),
        toolCall: toolCall(id, shown, input),
        options: choices
      },
      signal,
      (optionId, finish) => {
        const result: PermissionResult =
          optionId === "allow_once"
            ? { behavior: "allow" }
            : optionId === "allow_always" && updates.length
              ? { behavior: "allow", updatedPermissions: updates }
              : deny("The user declined this tool call.")
        if (finish(result) && name === "Bash" && result.behavior === "deny") this.denied(id)
        return Effect.void
      }
    )
  }

  /** Shows a plan, and asks whether Claude may leave plan mode, and for which mode. */
  private plan(
    id: ToolCallId,
    name: string,
    input: Schema.JsonObject,
    { signal, toolUseID }: AskOptions
  ) {
    const plan = typeof input.plan === "string" ? input.plan : ""
    if (plan)
      this.emit({
        type: "update",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: PlanId.make("plan"), content: plan }
        }
      })
    const modes = this.plans.modes()
    return this.request(
      {
        title: "Approve this plan?",
        description: plan
          ? "Claude starts on it once you approve, in the mode that you choose."
          : "Claude sent no plan with this request. It starts once you approve, in the mode that you choose.",
        toolCall: {
          ...toolCall(id, name, input),
          ...(plan ? { content: [{ type: "content", content: { type: "text", text: plan } }] } : {})
        },
        options: [
          { optionId: "reject_once", kind: "reject_once", name: "Keep planning" },
          ...modes.map((mode): Option => ({ optionId: mode, ...approvals[mode] }))
        ]
      },
      signal,
      (optionId, finish) => {
        const mode = modes.find((offered) => offered === optionId)
        if (mode)
          // Says the mode, or the CLI would pick one itself. It does not check
          // this one, and something else may have been chosen meanwhile. So it
          // is always the one that asks, and the driver sees to the rest.
          return this.plans.approve(mode, toolUseID, () =>
            finish({
              behavior: "allow",
              updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }]
            })
          )
        finish(
          deny(
            "The user has seen this plan and wants to keep planning. You are still in plan mode. " +
              "End your turn now: the user will say what to change."
          )
        )
        return Effect.void
      }
    )
  }

  private request(
    {
      toolCall: call,
      ...shown
    }: Pick<PermissionRequest, "title" | "description" | "options"> & { toolCall: ToolCallUpdate },
    signal: AbortSignal,
    /** Deals with the user's one answer: an option, or none. */
    decide: (
      optionId: string | undefined,
      finish: (result: PermissionResult) => boolean
    ) => Effect.Effect<void>
  ) {
    const { toolCallId: id } = call
    return this.wait(id, signal, "permission_withdrawn", (finish, pending) => {
      let answered = false
      this.emit({
        type: "permission_requested",
        ...shown,
        subject: { type: "tool_call", toolCall: { ...call, status: "paused" } },
        answer: (outcome) =>
          Effect.suspend(() => {
            if (answered || !pending()) return Effect.void
            answered = true
            return decide(outcome.outcome === "selected" ? outcome.optionId : undefined, finish)
          })
      })
    })
  }

  private wait(
    id: ToolCallId,
    signal: AbortSignal,
    withdrawn: "permission_withdrawn" | "question_withdrawn",
    ask: (finish: (result: PermissionResult) => boolean, pending: () => boolean) => void
  ) {
    this.pending.get(id)?.()
    return new Promise<PermissionResult>((resolve) => {
      const finish = (result: PermissionResult) => {
        if (this.pending.get(id) !== cancel) return false
        this.pending.delete(id)
        signal.removeEventListener("abort", cancel)
        resolve(result)
        return true
      }
      const cancel = () => {
        finish(deny("Request cancelled."))
        this.emit({ type: withdrawn, toolCallId: id })
      }
      this.pending.set(id, cancel)
      signal.addEventListener("abort", cancel, { once: true })
      ask(finish, () => this.pending.get(id) === cancel)
    })
  }
}
