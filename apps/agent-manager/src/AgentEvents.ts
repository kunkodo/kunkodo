import type { AgentEvent, WorkflowRunContext } from "@kunkodo/protocol"
import { element } from "./KunkodoXml.ts"

// One element per prompt (decision-review 0014). The protocol bounds the
// body, so it is escaped and passed through in full.
export const eventPrompt = (event: Exclude<AgentEvent, { type: "unknown" }>): string => {
  const base = { kind: event.type, workstream: event.workstreamId }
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
    "author-trust": event.author.trust,
    // Whose account it is among the Coordinator's members, a teammate's too.
    "author-member": event.author.member?.name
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
        : eventPrompt(event)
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
