import type { AgentEventInput } from "@kunkodo/protocol"
import { element } from "./KunkodoXml.ts"

// How an event is written for the agent (decision-review 0006, 0014): one
// `<kunkodo-event>` element per prompt. Its attributes say what happened, to
// which decision and by whom; its body is what the author wrote, the reason
// or the new decision's choice, escaped and never cut: the protocol bounds it
// at 100,000 characters, and the agent reads the rest of the record with
// `get_workstream`.

export const eventPrompt = (event: AgentEventInput): string =>
  element(
    "kunkodo-event",
    {
      kind: event.type,
      workstream: event.workstreamId,
      decision: event.decisionId,
      author: event.author.name,
      "superseded-by": event.type === "decision_superseded" ? event.newDecisionId : undefined
    },
    event.type === "decision_disputed" ? event.reason : event.choice
  )
