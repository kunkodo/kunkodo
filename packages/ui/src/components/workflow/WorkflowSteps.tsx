import { isUnderWay, type WorkflowPointerRow } from "@kunkodo/client"
import {
  isWebAddress,
  type WorkflowDefinition,
  type WorkflowRun,
  type WorkflowStepRun,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { isForgeEvent } from "../../lib/forge.ts"
import { EventCard } from "../session/EventCard.tsx"
import { WebLink, linkClass } from "../workstream/WebLink.tsx"

type Step = WorkflowDefinition["steps"][number]
type Write = Extract<Step, { type: "write" }>

const eventNames: Readonly<Record<string, string>> = {
  decision_disputed: "a decision is disputed",
  decision_superseded: "a decision is superseded",
  decision_stale: "a decision is marked stale",
  forge_state_changed: "a linked item changes state",
  forge_comment_added: "a comment is added to a linked item",
  forge_commits_pushed: "commits are pushed to a linked pull request",
  forge_checks_changed: "a linked item’s checks change"
}

export function definitionTrigger(trigger: WorkflowDefinition["trigger"]) {
  switch (trigger.type) {
    case "manual":
      return "Started by hand"
    case "decisions_written":
      return "An agent turn writes decisions in the workstream"
    case "event":
      return trigger.kinds.map((kind) => eventNames[kind] ?? kind).join(", ")
    case "unknown":
      return `Trigger unavailable (${trigger.raw.type})`
  }
}

export function workflowState({
  state,
  endedAt
}: {
  readonly state: string
  readonly endedAt: number | null
}) {
  return `${state.charAt(0).toUpperCase()}${state.slice(1)} · ${isUnderWay({ endedAt }) ? "Open" : "Ended"}`
}

function branchTarget(target: Extract<Step, { type: "branch" }>["goto"]) {
  return typeof target === "string"
    ? `step “${target}”`
    : target.type === "end"
      ? "the end of the run"
      : `an unavailable target (${target.raw.type})`
}

function writeAction(action: Write["action"]) {
  switch (action.type) {
    case "comment":
      return action.fromStep === undefined
        ? "Post a comment"
        : `Post the last message from step “${action.fromStep}” as a comment`
    case "labels":
      return [
        action.add?.length ? `Add labels ${action.add.join(", ")}` : undefined,
        action.remove?.length ? `Remove labels ${action.remove.join(", ")}` : undefined
      ]
        .filter(Boolean)
        .join(". ")
    case "state":
      return action.state === "open"
        ? "Reopen"
        : action.state === "closed"
          ? "Close"
          : `Set state to ${action.state}`
    case "jira_transition":
      return `Move the Jira issue to “${action.status}”`
    case "unknown":
      return `Write action unavailable (${action.raw.type})`
  }
}

function writeTarget(target: Write["target"]) {
  switch (target.type) {
    case "address":
      return target.url
    case "trigger_item":
      return "the item that started the run"
    case "unknown":
      return `an unavailable target (${target.raw.type})`
  }
}

export function WorkflowDefinitionView({
  definition
}: {
  readonly definition: WorkflowDefinition
}) {
  const writes = definition.steps.filter((step) => step.type === "write")
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        <strong>Trigger</strong> · {definitionTrigger(definition.trigger)}
      </p>
      <div>
        <p className="font-medium">Outside writes</p>
        {writes.length === 0 ? (
          <p>There are no write steps in this version.</p>
        ) : (
          <ul className="list-disc pl-5 wrap-anywhere">
            {writes.map((step) => (
              <li key={step.id}>
                {writeAction(step.action)} · {writeTarget(step.target)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <WorkflowSteps definition={definition} />
    </div>
  )
}

function StepDescription({ step }: { readonly step: Step }) {
  switch (step.type) {
    case "agent":
      return (
        <>
          <p>
            {step.agent === "claude" ? "Claude" : step.agent === "codex" ? "Codex" : step.agent} ·{" "}
            {step.mode}
            {step.model ? ` · ${step.model}` : ""} ·{" "}
            {step.session === "new"
              ? "Start a session"
              : step.session === "continue"
                ? "Continue the previous session"
                : step.session}
          </p>
          <p className="whitespace-pre-wrap wrap-anywhere">{step.prompt}</p>
        </>
      )
    case "write":
      return (
        <>
          <p>
            {writeAction(step.action)} · {writeTarget(step.target)}
          </p>
          {step.action.type === "comment" && step.action.text !== undefined && (
            <p className="whitespace-pre-wrap wrap-anywhere">{step.action.text}</p>
          )}
        </>
      )
    case "branch":
      return (
        <>
          <p>
            If “{step.when.step}” returns {step.when.field} equal to{" "}
            {JSON.stringify(step.when.equals)}, go to {branchTarget(step.goto)}. Otherwise continue
            to the next step.
          </p>
          {step.cap !== undefined && (
            <p>
              The branch can be taken up to {step.cap} times. The run fails if it tries to take it
              again.
            </p>
          )}
        </>
      )
    case "unknown":
      return <p>Step unavailable ({step.raw.type}).</p>
  }
}

export function WorkstreamEntryLink({
  workstreamId,
  entryId,
  children
}: {
  readonly workstreamId: WorkstreamId
  readonly entryId: string
  readonly children: React.ReactNode
}) {
  return (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId }}
      hash={`entry-${entryId}`}
      className={linkClass}
    >
      {children}
    </Link>
  )
}

function StepReading({
  reading,
  run,
  step,
  pointers
}: {
  readonly reading: WorkflowStepRun
  readonly run: WorkflowRun
  readonly step: Step | undefined
  readonly pointers: readonly WorkflowPointerRow[]
}) {
  const { result, sessionId } = reading
  const trigger = run.trigger
  const target =
    pointers[0]?.body.link.target ??
    (step?.type !== "write"
      ? undefined
      : step.target.type === "address"
        ? step.target.url
        : step.target.type === "trigger_item" &&
            trigger.type === "event" &&
            isForgeEvent(trigger.event)
          ? trigger.event.item.url
          : undefined)
  return (
    <div className="flex flex-col gap-1 rounded-md bg-muted p-2">
      <p className="font-medium">
        {workflowState(reading)} · Attempt {reading.iteration + 1}
      </p>
      {sessionId !== null && (
        <p>
          <Link className={linkClass} to="/sessions/$sessionId" params={{ sessionId }}>
            Open session
          </Link>
        </p>
      )}
      {result &&
        ("ended" in result ? (
          <>
            <p>Turn ended · {result.ended}</p>
            {result.lastMessage && (
              <details>
                <summary className="cursor-pointer">Last message</summary>
                <p className="whitespace-pre-wrap wrap-anywhere">{result.lastMessage}</p>
              </details>
            )}
            {result.decisions.length === 0 ? (
              <p>No decisions written.</p>
            ) : (
              <ul aria-label="Decisions written" className="list-disc pl-5">
                {result.decisions.map((id, index) => (
                  <li key={id}>
                    <WorkstreamEntryLink workstreamId={run.workstreamId} entryId={id}>
                      Decision {index + 1}
                    </WorkstreamEntryLink>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : "outcome" in result ? (
          <p>{result.outcome === "done" ? "Write completed." : `Write failed. ${result.reason}`}</p>
        ) : "goto" in result ? (
          <p>
            {result.goto === null
              ? "Continued to the next step."
              : `Went to ${branchTarget(result.goto)}.`}
          </p>
        ) : (
          <p>Result unavailable in this version of Kunkodo.</p>
        ))}
      {pointers.map((pointer, index) => (
        <p key={pointer.id}>
          <WorkstreamEntryLink workstreamId={run.workstreamId} entryId={pointer.id}>
            {pointers.length === 1
              ? "Open write in workstream log"
              : `Open write ${index + 1} in workstream log`}
          </WorkstreamEntryLink>
        </p>
      ))}
      {target && isWebAddress(target) && (
        <p>
          <WebLink target={target} shown={{ text: `Open item · ${target}`, code: false }} />
        </p>
      )}
    </div>
  )
}

export function RunTrigger({ run }: { readonly run: WorkflowRun }) {
  const { trigger } = run
  switch (trigger.type) {
    case "manual":
      return <p>Started by hand.</p>
    case "event":
      return <EventCard event={trigger.event} />
    case "decisions_written":
      return (
        <p>
          Started when{" "}
          <Link
            className={linkClass}
            to="/sessions/$sessionId"
            params={{ sessionId: trigger.sessionId }}
          >
            turn {trigger.turn} of a session
          </Link>{" "}
          wrote {trigger.decisions.length}{" "}
          {trigger.decisions.length === 1 ? "decision" : "decisions"}.
        </p>
      )
    case "unknown":
      return <p>Trigger unavailable ({trigger.raw.type}).</p>
  }
}

export function WorkflowSteps({
  definition,
  run,
  readings = [],
  pointers = []
}: {
  readonly definition?: WorkflowDefinition | undefined
  readonly run?: WorkflowRun | undefined
  readonly readings?: readonly WorkflowStepRun[]
  readonly pointers?: readonly WorkflowPointerRow[]
}) {
  const byStep = Map.groupBy(readings, (reading) => reading.stepId as string)
  const steps = new Map<string, Step | undefined>(
    definition?.steps.map((step, index) => [
      "id" in step ? step.id : `Unknown step ${index + 1}`,
      step
    ])
  )
  for (const id of byStep.keys()) if (!steps.has(id)) steps.set(id, undefined)
  return (
    <ol aria-label="Steps" className="flex flex-col gap-2">
      {Array.from(steps, ([id, step]) => {
        const attempts = byStep.get(id) ?? []
        const kind = step?.type ?? attempts[0]?.type
        return (
          <li key={id} className="flex flex-col gap-1 rounded-md border p-2 text-sm wrap-anywhere">
            <p className="font-medium">
              {kind === "agent"
                ? "Agent"
                : kind === "write"
                  ? "Write"
                  : kind === "branch"
                    ? "Branch"
                    : kind}{" "}
              · {id}
            </p>
            {step && <StepDescription step={step} />}
            {run &&
              (attempts.length === 0 ? (
                <p className="text-muted-foreground">
                  {isUnderWay(run) ? "Not started" : "Did not run"}
                </p>
              ) : (
                attempts.map((reading) => (
                  <StepReading
                    key={reading.iteration}
                    reading={reading}
                    run={run}
                    step={step}
                    pointers={pointers.filter(
                      ({ body }) =>
                        body.run.stepId === id && body.run.iteration === reading.iteration
                    )}
                  />
                ))
              ))}
          </li>
        )
      })}
    </ol>
  )
}

export function canEnable(definition: WorkflowDefinition) {
  return (
    definition.trigger.type !== "unknown" &&
    (definition.trigger.type !== "event" ||
      definition.trigger.kinds.every((kind) => Object.hasOwn(eventNames, kind))) &&
    definition.steps.every(
      (step) =>
        step.type !== "unknown" &&
        (step.type !== "write" ||
          (step.action.type !== "unknown" && step.target.type !== "unknown")) &&
        (step.type !== "agent" ||
          ((step.agent === "claude" || step.agent === "codex") &&
            (step.session === "new" || step.session === "continue"))) &&
        (step.type !== "write" ||
          step.action.type !== "state" ||
          step.action.state === "open" ||
          step.action.state === "closed") &&
        (step.type !== "branch" || typeof step.goto === "string" || step.goto.type === "end")
    )
  )
}
