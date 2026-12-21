import { Schema } from "effect"
import { unknownType } from "./Extensible.ts"
import { EntryId, WorkstreamId } from "./Ids.ts"
import { Author, Markdown, NonEmptyMarkdown } from "./Workstream.ts"

// Events that the Agent Manager hands an agent (decision-review 0006, 0014):
// what happened to a decision of its session's, as a prompt of their own.

const decisionFields = {
  workstreamId: WorkstreamId,
  decisionId: EntryId,
  /** Who disputed or superseded it. */
  author: Author
}

/** A person disputed the decision. `reason` is theirs, and can be empty. */
const DecisionDisputed = Schema.Struct({
  type: Schema.Literal("decision_disputed"),
  ...decisionFields,
  reason: Markdown
})

/** The decision was superseded by `newDecisionId`, whose choice this is. */
const DecisionSuperseded = Schema.Struct({
  type: Schema.Literal("decision_superseded"),
  ...decisionFields,
  newDecisionId: EntryId,
  choice: NonEmptyMarkdown
})

/** What a client sends with `SendEvent`: closed, as everything written is. */
export const AgentEventInput = Schema.Union([DecisionDisputed, DecisionSuperseded])
export type AgentEventInput = typeof AgentEventInput.Type

/** An event as it is read. Open: one that a later version adds decodes to `unknown`. */
export const AgentEvent = Schema.Union([
  AgentEventInput,
  unknownType(AgentEventInput.members.map((event) => event.fields.type.literal))
])
export type AgentEvent = typeof AgentEvent.Type

const KnownOrigin = Schema.Struct({ type: Schema.Literal("event"), event: AgentEvent })

/**
 * Where a prompt came from, when it was not the engineer's own words: an
 * event, which a client shows as a card. Open, as the event is.
 */
export const PromptOrigin = Schema.Union([KnownOrigin, unknownType(["event"])])
export type PromptOrigin = typeof PromptOrigin.Type
