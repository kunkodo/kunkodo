import {
  agentEventKinds,
  type AgentKind,
  maxBranchCap,
  maxLabels,
  maxWorkflowProblems,
  maxWorkflowSteps,
  type Workflow,
  workflowNameKey,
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
        "Read this workstream's newest decisions with Kunkodo's tools and compare them with the code. Reply with just ok if it follows them, otherwise with what does not.",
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
- "agent": one turn of an agent's session in that workstream. "agent": claude or codex. "session": new, or continue to go on with the run's last session, of the same agent. "mode", for claude: default (asks the engineer), acceptEdits, plan, dontAsk, auto, bypassPermissions (asks nobody); for codex: workspace (asks to go beyond the session's folder), read-only, read-only-never-ask, workspace-never-ask, auto, full-access (asks nobody). "model": only if the engineer names one. "prompt": sent exactly as written. The agent is told neither what started the run nor what earlier sessions did, so say where to look. Result: "ended" (${values(workflowResultFields.agent.ended)}) and "lastMessage".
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

/** Why a definition was not saved, with what to change in it, as many as the reader names. */
export const refusedDefinition = (problems: ReadonlyArray<string>) =>
  `Nothing was saved. Change this in the workflow and call write_workflow again:\n${problems
    .slice(0, maxWorkflowProblems)
    .map((problem) => `- ${problem}`)
    .join("\n")}`

/** The most workflows one `list_workflows` answers with. */
export const libraryPageSize = 50

/**
 * A page of the library by name, from after the name `after`. `next` is what
 * to give as `after` for the rest, and is missing on the last page. By the key
 * that no two workflows share, so a page is the same however the Coordinator's
 * database sorts, and a workflow added meanwhile moves no other.
 */
export const libraryPage = (workflows: ReadonlyArray<Workflow>, after?: string) => {
  const from = after === undefined ? undefined : workflowNameKey(after)
  const rest = workflows
    .map((workflow) => ({ workflow, key: workflowNameKey(workflow.name) }))
    .filter(({ key }) => from === undefined || key > from)
    .toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ workflow }) => workflow)
  const page = rest.slice(0, libraryPageSize)
  const last = page.at(-1)
  return {
    workflows: page,
    ...(rest.length > page.length && last !== undefined ? { next: last.name } : {})
  }
}
