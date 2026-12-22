import {
  agentEventKinds,
  type AgentKind,
  maxBranchCap,
  maxLabels,
  maxWorkflowProblems,
  maxWorkflowSteps,
  type Workflow,
  type WorkflowId,
  workflowResultFields
} from "@kunkodo/protocol"
import { Option, Schema } from "effect"

// What Kunkodo's tools for workflows say and check beside the Coordinator
// (workflows 0002, 0014). The tools themselves are in `KunkodoTools.ts`.

const values = (all: ReadonlyArray<string>) => all.join(", ")

/** The definition the guide shows: a loop, a way out and a write. */
export const exampleDefinition = {
  trigger: { type: "decisions_written" },
  steps: [
    {
      id: "review",
      type: "agent",
      agent: "codex",
      mode: "read-only-never-ask",
      prompt:
        "Read the decisions that started this run with Kunkodo's tools and compare them with the code. Reply with just ok if it follows them, otherwise with what does not.",
      session: "new"
    },
    {
      id: "retry",
      type: "branch",
      when: { step: "review", field: "ended", equals: "failed" },
      goto: "review",
      cap: 2
    },
    {
      id: "fine",
      type: "branch",
      when: { step: "review", field: "lastMessage", equals: "ok" },
      goto: { type: "end" }
    },
    {
      id: "report",
      type: "write",
      target: { type: "address", url: "https://github.com/acme/app/pull/12" },
      action: { type: "comment", fromStep: "review" }
    }
  ]
}

/**
 * The whole format of a definition, for the agent that writes one: short
 * enough to be in every session, so that no other call is needed for it
 * (0014). `readWorkflowDefinition` in the protocol is what it describes.
 */
export const definitionGuide = `What starts the workflow, and its steps in order: { "trigger", "steps" }. There are no expressions or templates, only literal text and the fields named here; any other field is refused.

"trigger" is one of:
- { "type": "event", "kinds": [...] }: a change to a decision or a linked item of the workstream the workflow is enabled for. Kinds: ${values(agentEventKinds)}. The engineer's own comments start nothing.
- { "type": "decisions_written" }: an agent's turn recorded decisions there. A run's own agents do not count.
- { "type": "manual" }: the engineer starts it.

"steps" has 1 to ${maxWorkflowSteps}, each with an "id" of its own (lower-case letters, digits, - and _, a letter first) and a "type":
- "agent": one turn of an agent's session in that workstream. "agent": claude or codex. "session": new, or continue to go on with the run's last session, of the same agent. "mode", for claude: default (asks the engineer), acceptEdits, plan, dontAsk, auto, bypassPermissions (asks nobody); for codex: workspace (asks to go beyond the session's folder), read-only, read-only-never-ask, workspace-never-ask, auto, full-access (asks nobody). "model": only if the engineer names one. "prompt": sent exactly as written. A new session is first told what started the run: the event with its item and author, the turn and its decisions, or the engineer. It is not told what the run's other sessions did. Result: "ended" (${values(workflowResultFields.agent.ended)}) and "lastMessage".
- "write": one write as the engineer. "target": { "type": "trigger_item" }, the item the event is about, with forge_ kinds only, or { "type": "address", "url" }, an item linked from the workstream. "action": { "type": "comment", "text" }, or { "type": "comment", "fromStep" } to post an agent step's last message; { "type": "labels", "add": [...], "remove": [...] }, either or both, up to ${maxLabels} each; { "type": "state", "state": "open" or "closed" }; { "type": "jira_transition", "status": the status's name }. Labels and state are for GitHub and Gitea, jira_transition for Jira. Result: "outcome" (${values(workflowResultFields.write.outcome)}).
- "branch": "when": { "step", "field", "equals" } tests whether a result's field is exactly that text. If so the run goes to "goto": a step's id, or { "type": "end" } to end the run. If not, it goes on to the next step. Going back to an earlier step is a loop and needs a "cap", from 1 to ${maxBranchCap}: how many times a run may take it before the run fails. A branch to the end takes no cap.

A step may use only the result of a step that has run by then, whichever way every branch went. A failed agent turn or write does not stop the run: branch on its result.

Example: ${JSON.stringify(exampleDefinition)}`

/** The agents a step can name. */
export const stepAgents = ["claude", "codex"] as const satisfies ReadonlyArray<AgentKind>

const Steps = Schema.Struct({ steps: Schema.Array(Schema.Unknown) })
const AgentStepMode = Schema.Struct({
  type: Schema.Literal("agent"),
  agent: Schema.Literals(stepAgents),
  mode: Schema.NonEmptyString
})
const stepsOf = Schema.decodeUnknownOption(Steps)
const agentStepOf = Schema.decodeUnknownOption(AgentStepMode)

/**
 * The agent steps with a mode their agent does not have, which would fail the
 * run at that step. `modesOf` gives an agent's modes, or nothing where this
 * Agent Manager does not know them. What else is wrong with the definition is
 * the Coordinator's to say.
 */
export const modeProblems = (
  definition: unknown,
  modesOf: (agent: (typeof stepAgents)[number]) => ReadonlyArray<string> | undefined
): ReadonlyArray<string> =>
  Option.match(stepsOf(definition), {
    onNone: () => [],
    onSome: ({ steps }) =>
      steps.flatMap((step, index) => {
        const found = agentStepOf(step)
        if (Option.isNone(found)) return []
        const { agent, mode } = found.value
        const modes = modesOf(agent)
        return modes === undefined || modes.includes(mode)
          ? []
          : [
              `steps[${index}].mode: ${JSON.stringify(mode.slice(0, 100))} is not a mode of ${agent}. Its modes: ${values(modes)}`
            ]
      })
  })

/**
 * The most a tool answers with, in bytes of UTF-8 as JSON. Codex 0.178.0 cuts
 * the middle out of an answer over 12,000, its own first lines included
 * (0014), and Claude Code saves one over 50,000 characters to a file.
 */
export const maxAnswerBytes = 11_000
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const fits = (value: unknown) => bytesOf(value) <= maxAnswerBytes

/** Why a definition was not saved, with what to change in it, as many problems as fit. */
export const refusedDefinition = (problems: ReadonlyArray<string>) => {
  const told = (count: number) => {
    const left = problems.length - count
    return [
      "Nothing was saved. Change this in the workflow and call write_workflow again:",
      ...problems.slice(0, count).map((problem) => `- ${problem}`),
      ...(left === 0 ? [] : [`- and ${left} more, once these are changed`])
    ].join("\n")
  }
  let count = Math.min(problems.length, maxWorkflowProblems)
  while (count > 1 && !fits(told(count))) count--
  return told(count)
}

/** The most workflows one `list_workflows` answers with. */
export const libraryPageSize = 50

/**
 * A page of the library in the order the workflows were made, from after the
 * one with the id `after`: as many as fit. `next` is what to give as `after`
 * for the rest, and is missing on the last page. By id, which never changes,
 * so that nothing renamed or added between two pages is missed.
 */
export const libraryPage = (workflows: ReadonlyArray<Workflow>, after?: WorkflowId) => {
  const rest = workflows
    .filter(({ id }) => after === undefined || id > after)
    .toSorted((a, b) => (a.id < b.id ? -1 : 1))
  const page = (count: number) => {
    const last = rest[count - 1]
    return {
      workflows: rest.slice(0, count),
      ...(rest.length > count && last !== undefined ? { next: last.id } : {})
    }
  }
  let count = Math.min(rest.length, libraryPageSize)
  while (count > 1 && !fits(page(count))) count--
  return page(count)
}

/** How much of a text an outline shows. */
const outlinedText = 200
/** The most bytes of one step in an outline: a step with many long labels passes it. */
const maxOutlinedStep = 4000

type Json = Schema.Json
const isObject = (value: Json | undefined): value is Schema.JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The start of a text, never half of a character, and how long it is. */
const cutText = (text: string) => ({
  cut: text.slice(0, outlinedText).replace(/[\uD800-\uDBFF]$/, ""),
  length: text.length
})

/** The value with each long text in it cut to its start and its length. */
const outline = (value: Json): Json => {
  if (typeof value === "string") return value.length > outlinedText ? cutText(value) : value
  if (Array.isArray(value)) return value.map(outline)
  return isObject(value)
    ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, outline(field)]))
    : value
}

/**
 * One step or a trigger, outlined. One that is long whatever is cut, such as a
 * step of a later version, is the start of its JSON.
 */
const outlinePart = (part: Json): Json => {
  const outlined = outline(part)
  if (bytesOf(outlined) <= maxOutlinedStep) return outlined
  const { id, type } = isObject(part) ? part : {}
  return {
    ...(typeof id === "string" ? { id: id.slice(0, outlinedText) } : {}),
    ...(typeof type === "string" ? { type: type.slice(0, outlinedText) } : {}),
    ...cutText(JSON.stringify(part))
  }
}

/** A definition as the Coordinator sends it, without its name. */
export interface WrittenDefinition {
  readonly trigger: Json
  readonly steps: ReadonlyArray<Json>
}

/**
 * What `get_workflow` shows of a definition beside `head`, which it always
 * gives: all of it where that fits, ready to be sent back. Otherwise an outline
 * of the steps from `fromStep` on, as many as fit, each long text cut to its
 * start and its length; `nextStep` is where the rest begins. An outline is not
 * of a definition's shape, whatever it has room for: sent back as one, it
 * would drop the steps it leaves out.
 */
export const showDefinition = (
  head: Schema.JsonObject,
  { trigger, steps }: WrittenDefinition,
  fromStep = 0
) => {
  const whole = { whole: true, definition: { trigger, steps } }
  if (fromStep === 0 && fits({ ...head, ...whole })) return whole
  const rest = steps
    .slice(fromStep)
    .map((step, index) => ({ index: fromStep + index, step: outlinePart(step) }))
  const page = (count: number) => ({
    whole: false,
    outline: {
      trigger: outlinePart(trigger),
      stepCount: steps.length,
      shownSteps: rest.slice(0, count)
    },
    ...(count < rest.length ? { nextStep: fromStep + count } : {})
  })
  let count = rest.length
  while (count > 1 && !fits({ ...head, ...page(count) })) count--
  return page(count)
}

/** Where a step's own long text is: its prompt, or its comment. */
const longText = (step: Schema.JsonObject) => {
  if (typeof step.prompt === "string")
    return { text: step.prompt, without: (prompt: Json): Json => ({ ...step, prompt }) }
  const { action } = step
  if (isObject(action) && typeof action.text === "string")
    return {
      text: action.text,
      without: (text: Json): Json => ({ ...step, action: { ...action, text } })
    }
  return undefined
}

/**
 * One step in full beside `head`. Where it does not fit, its prompt or its
 * comment comes in parts, from `from` on, in UTF-16 units: `next` is where the
 * following part begins, missing on the last. Every other field a step can
 * have is short enough to be whole.
 */
export const showStep = (head: Schema.JsonObject, step: Json, from = 0) => {
  if (from === 0 && fits({ ...head, step })) return { step }
  const long = isObject(step) ? longText(step) : undefined
  if (long === undefined) return { step: outlinePart(step) }
  const { text } = long
  const answer = (part: string, next?: number) => ({
    step: long.without(cutText(text)),
    text: { from, part, length: text.length, ...(next === undefined ? {} : { next }) }
  })
  let left = maxAnswerBytes - bytesOf({ ...head, ...answer("", text.length) })
  if (left < 100) return { step: outlinePart(step) }
  let end = from
  for (const character of text.slice(from)) {
    // Its bytes in JSON, without the quotes around it.
    left -= bytesOf(character) - 2
    if (left < 0) break
    end += character.length
  }
  return answer(text.slice(from, end), end < text.length ? end : undefined)
}
