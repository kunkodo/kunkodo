import type { AgentEvent, WorkflowRunContext } from "@kunkodo/protocol"
import { element } from "./KunkodoXml.ts"

// One element per prompt (decision-review 0014). The protocol bounds the
// body, so it is escaped and passed through in full. `cut` says that a run
// kept only the start of it.
export const eventPrompt = (
  event: Exclude<AgentEvent, { type: "unknown" }>,
  cut?: "true"
): string => {
  const base = { kind: event.type, workstream: event.workstreamId, cut }
  if (event.type === "decision_disputed" || event.type === "decision_superseded") {
    return element(
      "kunkodo-event",
      {
        ...base,
        decision: event.decisionId,
        author: event.author.name,
        "superseded-by": event.type === "decision_superseded" ? event.newDecisionId : undefined
      },
      event.type === "decision_disputed" ? event.reason : event.choice
    )
  }
  // The checker found that a turn upended it (evidence-pointers-jira 0003):
  // its check, the turn, and the checker's reason.
  if (event.type === "decision_stale") {
    return element(
      "kunkodo-event",
      {
        ...base,
        decision: event.decisionId,
        author: event.author.name,
        check: event.checkId,
        session: event.turn.id,
        turn: String(event.turn.turn)
      },
      event.reason
    )
  }

  const attributes = {
    ...base,
    item: event.item.url,
    author: event.author.login ?? undefined,
    "author-trust": event.author.trust
  }
  switch (event.type) {
    case "forge_state_changed":
      // A Jira issue's status by its own name (evidence-pointers-jira 0013).
      return element("kunkodo-event", { ...attributes, status: event.status }, event.state)
    case "forge_comment_added":
      return element("kunkodo-event", attributes, event.body)
    case "forge_commits_pushed":
      return element("kunkodo-event", attributes, event.headSha)
    case "forge_checks_changed":
      return element("kunkodo-event", { ...attributes, head: event.headSha }, event.checks)
  }
}

/** The most UTF-16 units of each text that a run keeps of its trigger (workflows 0011). */
const maxTriggerText = 2048
const cutMark = "…"

/** A text as a run keeps it, with a mark at its end when it was cut. */
export const triggerText = (text: string) =>
  (text.length > maxTriggerText
    ? text.slice(0, maxTriggerText - cutMark.length) + cutMark
    : text
  ).toWellFormed()

const wasCut = (event: Exclude<AgentEvent, { type: "unknown" }>) => {
  const body =
    "body" in event
      ? event.body
      : "reason" in event
        ? event.reason
        : "choice" in event
          ? event.choice
          : ""
  return body.length === maxTriggerText && body.endsWith(cutMark)
}

/**
 * What started a run, for the agent of a session the run makes (workflows
 * 0015): an event as any session is given it, the turn that wrote decisions
 * with their ids, or that the engineer started it.
 */
export const triggerPrompt = ({
  trigger,
  workstreamId: workstream
}: Pick<WorkflowRunContext, "trigger" | "workstreamId">): string => {
  switch (trigger.type) {
    case "event": {
      const { event } = trigger
      return event.type === "unknown"
        ? element("kunkodo-event", { kind: event.raw.type, workstream }, "")
        : eventPrompt(event, wasCut(event) ? "true" : undefined)
    }
    case "decisions_written":
      return element(
        "kunkodo-event",
        {
          kind: trigger.type,
          workstream,
          session: trigger.sessionId,
          turn: String(trigger.turn)
        },
        trigger.decisions.join("\n")
      )
    case "manual":
      return element(
        "kunkodo-event",
        { kind: trigger.type, workstream },
        "The engineer started this run by hand."
      )
  }
}
