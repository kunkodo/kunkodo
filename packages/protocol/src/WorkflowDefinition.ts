import { Effect, Schema, SchemaIssue } from "effect"
import { type AgentEventKind, agentEventKinds } from "./AgentEvent.ts"
import { openEnum, unknownType } from "./Extensible.ts"
import { ForgeStatusName } from "./Forge.ts"
import {
  type JiraSites,
  noJiraSites,
  recogniseForgeItem,
  type RecognisedForgeItem
} from "./LinkRecognition.ts"
import { maxLinkTargetLength, wellFormed, WorkflowName } from "./Workstream.ts"
import { WorkflowStepId } from "./Ids.ts"

// A workflow as data (workflows 0002): what starts it, and its steps in
// order. Every step kind is a function of the typed step API in
// `@kunkodo/workflow`, so nothing here is an expression or a template: only
// literals, and named fields of an earlier step's typed result. Written
// closed and bounded (`readWorkflowDefinition`); read open and without the
// bounds, which a later version may move.

export const maxWorkflowSteps = 50
/** The most UTF-16 code units in an agent step's prompt. */
export const maxWorkflowPromptLength = 20_000
/** Of a comment's own text: under Jira's limit of 32,767 with Kunkodo's footer. */
// Reserve room within 30,000 units for the longest marker and attribution.
export const maxWorkflowCommentLength = 29_500
/** Of a value an agent's last message is compared with. */
export const maxWorkflowLiteralLength = 1000
/** GitHub's and Gitea's limit on a label's name. */
export const maxLabelLength = 50
export const maxLabels = 20
/** The most times a run takes one branch: the bound on every loop (0003). */
export const maxBranchCap = 20
/**
 * Of the whole definition as JSON: room for the longest prompt and the longest
 * comment, and no more than an agent can write in one call (0014).
 */
export const maxWorkflowDefinitionLength = 60_000

/**
 * What a branch can test of a step's typed result: its fields, each with the
 * values it can have, or null for any text. A step kind that is not here has
 * no result.
 */
export const workflowResultFields = {
  agent: { ended: ["completed", "failed", "cancelled"], lastMessage: null },
  write: { outcome: ["done", "failed"] }
} as const satisfies Record<string, Record<string, ReadonlyArray<string> | null>>

const tagged = <Type extends string, Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields
) => Schema.Struct({ type: Schema.Literal(type), ...fields })

/** An end target is distinct from a step whose id happens to be "end". */
const EndBranchTarget = tagged("end", {})
export const WorkflowBranchTarget = Schema.Union([WorkflowStepId, EndBranchTarget]).annotate({
  message: "Expected a step id or an object whose type is one of: end"
})

// As it is read.

const ReadTrigger = Schema.Union([
  tagged("event", { kinds: Schema.Array(openEnum(agentEventKinds)) }),
  tagged("decisions_written", {}),
  tagged("manual", {})
])

const ReadTarget = Schema.Union([
  tagged("trigger_item", {}),
  tagged("address", { url: Schema.String })
])

const ReadAction = Schema.Union([
  tagged("comment", {
    text: Schema.optionalKey(Schema.String),
    fromStep: Schema.optionalKey(Schema.String)
  }),
  tagged("labels", {
    add: Schema.optionalKey(Schema.Array(Schema.String)),
    remove: Schema.optionalKey(Schema.Array(Schema.String))
  }),
  tagged("state", { state: openEnum(["open", "closed"]) }),
  tagged("jira_transition", { status: Schema.String })
])

const openTag = <
  Members extends ReadonlyArray<Schema.Top & { fields: { type: { literal: string } } }>
>(
  members: Members
) => unknownType(members.map((member) => member.fields.type.literal))

const ReadStep = Schema.Union([
  tagged("agent", {
    id: Schema.String,
    agent: openEnum(["claude", "codex"]),
    mode: Schema.String,
    model: Schema.optionalKey(Schema.String),
    prompt: Schema.String,
    session: openEnum(["new", "continue"])
  }),
  tagged("write", {
    id: Schema.String,
    target: Schema.Union([ReadTarget, openTag(ReadTarget.members)]),
    action: Schema.Union([ReadAction, openTag(ReadAction.members)])
  }),
  tagged("branch", {
    id: Schema.String,
    when: Schema.Struct({
      step: Schema.String,
      field: Schema.String,
      equals: Schema.Json
    }),
    goto: Schema.Union([Schema.String, EndBranchTarget, unknownType(["end"])]),
    cap: Schema.optionalKey(Schema.Int)
  })
])

/**
 * A workflow's definition as it is read (workflows 0002). Open: a trigger, a
 * step, a target or an action a later version adds decodes to `unknown`. A
 * reader that would run one refuses a definition with any.
 */
export const WorkflowDefinition = Schema.Struct({
  name: Schema.String,
  trigger: Schema.Union([ReadTrigger, openTag(ReadTrigger.members)]),
  steps: Schema.Array(Schema.Union([ReadStep, openTag(ReadStep.members)]))
})
export type WorkflowDefinition = typeof WorkflowDefinition.Type

// As it is written.

const text = (max: number) => Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(max))
/** `text` without line breaks or other control characters: a name. */
const line = (max: number) =>
  text(max).check(
    Schema.makeFilter(
      // oxlint-disable-next-line no-control-regex -- they are what is refused
      (value: string) => !/[\u0000-\u001f\u007f]/.test(value) || "Expected no control characters"
    )
  )
/** A web address as it is sent: what is not plain in one is percent-encoded. */
const address = text(maxLinkTargetLength).check(
  Schema.isPattern(/^[!#-[\]-~]*$/, {
    message:
      "Expected an address with spaces, quotes and other than ASCII characters percent-encoded"
  })
)
const distinct = Schema.makeFilter(
  (values: ReadonlyArray<string>) =>
    new Set(values).size === values.length || "Expected no value twice"
)
const oneOf = (types: ReadonlyArray<string>) => ({
  message: `Expected an object whose type is one of: ${types.join(", ")}`
})

const Trigger = Schema.Union([
  /**
   * An event of one of these kinds, on any decision or linked item of the
   * workstream the workflow is enabled for (0004).
   */
  tagged("event", {
    kinds: Schema.NonEmptyArray(Schema.Literals(agentEventKinds)).check(distinct)
  }),
  /** An agent's turn that wrote decisions there. */
  tagged("decisions_written", {}),
  /** The engineer, by hand. */
  tagged("manual", {})
]).annotate(oneOf(["event", "decisions_written", "manual"]))

/**
 * Starts a session in the run's workstream, or continues the run's previous
 * one, and ends when that turn does (0003). The mode and the model are the
 * agent's own names for them, as a session's are.
 */
const AgentStep = tagged("agent", {
  id: WorkflowStepId,
  agent: Schema.Literals(["claude", "codex"]),
  mode: line(100),
  model: Schema.optionalKey(line(200)),
  prompt: text(maxWorkflowPromptLength),
  session: Schema.Literals(["new", "continue"])
})

/** A path segment that a URL drops when it is read, so that no address can name it. */
export const isDotSegment = (text: string) => text === "." || text === ".."

const LabelName = line(maxLabelLength).check(
  Schema.makeFilter(
    (name: string) =>
      !isDotSegment(name) || 'Expected a label other than "." and "..", which no address can name'
  )
)
const Labels = Schema.NonEmptyArray(LabelName).check(Schema.isMaxLength(maxLabels), distinct)

const Action = Schema.Union([
  /** The literal text, or an earlier agent step's last message. */
  tagged("comment", {
    text: Schema.optionalKey(text(maxWorkflowCommentLength)),
    fromStep: Schema.optionalKey(WorkflowStepId)
  }).check(
    Schema.makeFilter(
      (comment) =>
        (comment.text === undefined) !== (comment.fromStep === undefined) ||
        "Expected either text or fromStep, and not both"
    )
  ),
  tagged("labels", {
    add: Schema.optionalKey(Labels),
    remove: Schema.optionalKey(Labels)
  }).check(
    Schema.makeFilter(({ add, remove }) => {
      if (add === undefined && remove === undefined) return "Expected labels to add or to remove"
      // The forges tell labels apart without their case.
      const added = new Set(add?.map((label) => label.toLowerCase()))
      return (
        !remove?.some((label) => added.has(label.toLowerCase())) ||
        "Expected no label both added and removed"
      )
    })
  ),
  tagged("state", { state: Schema.Literals(["open", "closed"]) }),
  /** By the name of the status it moves to, never by a transition's id (0005). */
  tagged("jira_transition", { status: ForgeStatusName })
]).annotate(oneOf(["comment", "labels", "state", "jira_transition"]))

/** One write at a forge or a Jira site, as the engineer (0005). */
const WriteStep = tagged("write", {
  id: WorkflowStepId,
  target: Schema.Union([
    /** The item the event that started the run is about. */
    tagged("trigger_item", {}),
    /** An item linked from the workstream, by its address. */
    tagged("address", { url: address })
  ]).annotate(oneOf(["trigger_item", "address"])),
  action: Action
})

/**
 * Goes to the target step or ends the run when an earlier result matches,
 * and goes on to the next step otherwise. `cap` limits how many times a run
 * may take a branch to a named step. It is required when going backward (0012).
 */
const BranchStep = tagged("branch", {
  id: WorkflowStepId,
  when: Schema.Struct({
    step: WorkflowStepId,
    field: text(100),
    equals: text(maxWorkflowLiteralLength)
  }),
  goto: WorkflowBranchTarget,
  cap: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxBranchCap })))
}).check(
  Schema.makeFilter(({ goto, cap }) =>
    typeof goto === "string" || cap === undefined
      ? undefined
      : { path: ["cap"], issue: "Remove the cap from a branch that ends the run" }
  )
)

/**
 * The shape of a definition as it is written. `readWorkflowDefinition` also
 * checks what a schema cannot say of each step alone.
 */
export const WorkflowDefinitionInput = Schema.Struct({
  name: WorkflowName,
  trigger: Trigger,
  steps: Schema.NonEmptyArray(
    Schema.Union([AgentStep, WriteStep, BranchStep]).annotate(oneOf(["agent", "write", "branch"]))
  ).check(Schema.isMaxLength(maxWorkflowSteps))
})
export type WorkflowDefinitionInput = typeof WorkflowDefinitionInput.Type
export type WorkflowStepInput = WorkflowDefinitionInput["steps"][number]

/** The most problems one refusal names, and the most characters in each. */
export const maxWorkflowProblems = 20
export const maxWorkflowProblemLength = 500

/**
 * A definition that is not one Kunkodo runs. `problems` say what is wrong and
 * where, in words an agent can act on, the first `maxWorkflowProblems`.
 */
export class InvalidWorkflowDefinition extends Schema.TaggedError<
  InvalidWorkflowDefinition,
  { readonly brand: unique symbol }
>()("InvalidWorkflowDefinition", { problems: Schema.Array(Schema.String) }) {}

const invalid = (problems: ReadonlyArray<string>) =>
  new InvalidWorkflowDefinition({
    problems: problems
      .slice(0, maxWorkflowProblems)
      .map((problem) =>
        problem.length > maxWorkflowProblemLength
          ? `${problem.slice(0, maxWorkflowProblemLength - 1)}…`
          : problem
      )
  })

const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1()

const shapeProblems = (issue: SchemaIssue.Issue) =>
  standardIssues(issue).issues.map(({ path, message }) => {
    let where = ""
    for (const segment of path ?? []) {
      const key = typeof segment === "object" ? segment.key : segment
      if (typeof key === "number") where += `[${key}]`
      else where += where === "" ? String(key) : `.${String(key)}`
    }
    const at = where === "" ? "The definition" : where
    if (message === "Missing key") return `${at} is missing`
    if (message === "Expected no excess property") return `${at} is not a field Kunkodo knows here`
    return `${at}: ${message}`
  })

/**
 * What a run can have behind it as it reaches a step, whichever way it came:
 * the steps it has surely run, and whose session, if any, `continue` would
 * go on with.
 */
interface Arrival {
  readonly ran: ReadonlySet<string>
  readonly sessions: ReadonlySet<"claude" | "codex" | "none">
}

/**
 * `Arrival` at each step, from the first one on, taking every branch both
 * ways. Conservative: that two branches test the same result, and so go the
 * same way, is not seen (0008).
 */
const arrivals = (
  steps: ReadonlyArray<WorkflowStepInput>,
  indexOf: ReadonlyMap<string, number>
) => {
  const at: Array<Arrival | undefined> = [{ ran: new Set(), sessions: new Set(["none"]) }]
  const waiting = [0]
  const reach = (index: number, arrival: Arrival) => {
    if (index >= steps.length) return
    const known = at[index]
    const ran =
      known === undefined
        ? arrival.ran
        : new Set([...known.ran].filter((id) => arrival.ran.has(id)))
    const sessions = new Set([...(known?.sessions ?? []), ...arrival.sessions])
    if (known !== undefined && ran.size === known.ran.size && sessions.size === known.sessions.size)
      return
    at[index] = { ran, sessions }
    waiting.push(index)
  }
  for (let index = waiting.pop(); index !== undefined; index = waiting.pop()) {
    const step = steps[index]!
    const { ran, sessions } = at[index]!
    const after: Arrival = {
      ran: new Set([...ran, step.id]),
      sessions: step.type === "agent" ? new Set([step.agent]) : sessions
    }
    reach(index + 1, after)
    const target =
      step.type === "branch" && typeof step.goto === "string" ? indexOf.get(step.goto) : undefined
    if (target !== undefined) reach(target, after)
  }
  return at
}

type WriteAction = Extract<WorkflowStepInput, { readonly type: "write" }>["action"]["type"]
type ItemKind = "pull-request" | "issue" | "commit" | "jira-issue"

/** What each kind of event at a forge can be about. */
const eventItems: Partial<Record<AgentEventKind, ReadonlyArray<ItemKind>>> = {
  forge_state_changed: ["pull-request", "issue", "jira-issue"],
  forge_comment_added: ["pull-request", "issue", "commit", "jira-issue"],
  forge_commits_pushed: ["pull-request"],
  forge_checks_changed: ["pull-request", "commit"]
}

/** What each write can be made to (0005). */
const actionItems: Record<WriteAction, ReadonlyArray<ItemKind>> = {
  comment: ["pull-request", "issue", "jira-issue"],
  labels: ["pull-request", "issue"],
  state: ["pull-request", "issue"],
  jira_transition: ["jira-issue"]
}

const writeProblem = (
  { target, action }: Extract<WorkflowStepInput, { readonly type: "write" }>,
  trigger: WorkflowDefinitionInput["trigger"],
  sites: JiraSites
): string | undefined => {
  if (target.type === "trigger_item") {
    if (trigger.type !== "event")
      return "writes to the item the trigger is about, but only an event trigger has one. Give the item's address instead"
    const about = trigger.kinds.filter((kind) => !kind.startsWith("forge_"))
    if (about.length > 0)
      return `writes to the item the trigger is about, but ${about.join(" and ")} events are about a decision, not an item. Give the item's address instead, or trigger on forge events only`
    const takes = actionItems[action.type]
    return trigger.kinds.some((kind) => eventItems[kind]?.some((item) => takes.includes(item)))
      ? undefined
      : `makes a ${action.type} write to the item the trigger is about, but ${trigger.kinds.join(" and ")} events are never about an item that takes one`
  }
  const item = recogniseForgeItem(target.url, sites)
  if (item === undefined || item.kind === "commit")
    return "writes to an address that is not a pull request's or an issue's at GitHub, a Gitea or a Jira site the engineer added"
  const jira = (item.forge satisfies RecognisedForgeItem).provider === "jira"
  if (action.type === "jira_transition" && !jira) return "moves an issue that is not at a Jira site"
  if ((action.type === "labels" || action.type === "state") && jira)
    return "changes the labels or the state of a Jira issue. Use jira_transition for a Jira issue's status; its labels cannot be changed"
  return undefined
}

// So that an agent whose branches rule a path out knows why it is refused.
const bothWays = " (each branch is taken to go either way)"

/** What is wrong between the parts of a definition whose shape is right. */
const relationProblems = (
  { trigger, steps }: WorkflowDefinitionInput,
  sites: JiraSites
): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const indexOf = new Map<string, number>()
  for (const [index, { id }] of steps.entries()) {
    if (indexOf.has(id)) problems.push(`Two steps have the id "${id}". Give each step its own`)
    else indexOf.set(id, index)
  }
  // Which step an id names is not settled, so nothing more can be said.
  if (problems.length > 0) return problems
  const before = arrivals(steps, indexOf)
  for (const [index, step] of steps.entries()) {
    const problem = (what: string) => problems.push(`Step "${step.id}" ${what}`)
    const { ran, sessions } = before[index]!
    const named = (id: string) => steps[indexOf.get(id) ?? -1]
    const missing = (id: string) =>
      named(id) === undefined
        ? `names the step "${id}", which is not in the workflow`
        : ran.has(id)
          ? undefined
          : `needs the result of "${id}", but a run can reach it without having run "${id}"${bothWays}`
    if (step.type === "agent" && step.session === "continue") {
      const others = [...sessions].filter((session) => session !== step.agent)
      if (others.includes("none"))
        problem(
          `continues the run's session, but a run can reach it with no agent step before it${bothWays}`
        )
      else if (others.length > 0)
        problem(
          `continues the run's session as ${step.agent}, but a run can reach it with a session of ${others[0]}${bothWays}`
        )
    }
    if (step.type === "write") {
      const wrong = writeProblem(step, trigger, sites)
      if (wrong !== undefined) problem(wrong)
      if (step.action.type === "comment" && step.action.fromStep !== undefined) {
        const { fromStep } = step.action
        const wrongSource = missing(fromStep)
        if (wrongSource !== undefined) problem(wrongSource)
        else if (named(fromStep)?.type !== "agent")
          problem(`comments with the last message of "${fromStep}", which is not an agent step`)
      }
    }
    if (step.type === "branch") {
      const { when, goto, cap } = step
      const wrongSource = missing(when.step)
      const source = named(when.step)
      if (wrongSource !== undefined) problem(wrongSource)
      else if (source !== undefined) {
        const fields: Record<string, ReadonlyArray<string> | null> =
          source.type === "branch" ? {} : workflowResultFields[source.type]
        const names = Object.keys(fields)
        if (names.length === 0) problem(`tests "${when.step}", a branch, which has no result`)
        else if (!names.includes(when.field))
          problem(`tests "${when.field}" of "${when.step}". Its result has: ${names.join(", ")}`)
        else {
          const values = fields[when.field]
          if (values != null && !values.includes(when.equals))
            problem(
              `tests whether "${when.field}" is "${when.equals}", which it never is. It is one of: ${values.join(", ")}`
            )
        }
      }
      if (typeof goto !== "string") continue
      const target = indexOf.get(goto)
      if (target === undefined) {
        const hint = goto === "end" ? '. To end the run, use { "type": "end" }' : ""
        problem(`goes to the step "${goto}", which is not in the workflow${hint}`)
      } else if (target === index) problem("goes to itself, and would test the same result again")
      else if (target < index && cap === undefined)
        problem(
          `goes back to "${goto}", so it needs a cap: how many times a run may go back, from 1 to ${maxBranchCap}`
        )
    }
  }
  return problems
}

/**
 * A definition from what an agent wrote, or what is wrong with it: its shape
 * first, with a field Kunkodo does not know refused rather than dropped, and
 * then how its parts fit. `sites` are the Jira sites the engineer added,
 * which the Coordinator knows: without them only an `atlassian.net` address
 * is a Jira issue's.
 */
export const readWorkflowDefinition = Effect.fn("readWorkflowDefinition")(function* (
  written: unknown,
  sites: JiraSites = noJiraSites
) {
  const definition = yield* Schema.decodeUnknownEffect(WorkflowDefinitionInput, {
    errors: "all",
    onExcessProperty: "error"
  })(written).pipe(
    Effect.catchTag("SchemaError", ({ issue }) => Effect.fail(invalid(shapeProblems(issue))))
  )
  const length = JSON.stringify(definition).length
  if (length > maxWorkflowDefinitionLength)
    return yield* invalid([
      `The definition is ${length} characters of JSON, over the limit of ${maxWorkflowDefinitionLength}. Shorten its prompts and comments`
    ])
  const problems = relationProblems(definition, sites)
  if (problems.length > 0) return yield* invalid(problems)
  return definition
})
