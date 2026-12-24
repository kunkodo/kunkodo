import { Schema } from "effect"
import { unknownType } from "./Extensible.ts"
import {
  CommitSha,
  ForgeCheckState,
  ForgeItemRef,
  ForgeItemState,
  ForgeLogin,
  ForgeStatusName,
  ForgeTrust,
  KnownForgeCheckState,
  KnownForgeItemState,
  KnownForgeTrust
} from "./Forge.ts"
import { EntryId, IdempotencyKey, SessionId, WorkflowStepOrigin, WorkstreamId } from "./Ids.ts"
import {
  Author,
  EntrySession,
  ForgeProvider,
  Markdown,
  maxLinkTargetLength,
  NamedMember,
  NonEmptyMarkdown,
  wellFormed
} from "./Workstream.ts"

// Events that the Agent Manager hands an agent (decision-review 0006, 0014;
// events-integrations 0003): what happened to a decision or a forge item that
// its session follows, as a prompt of their own. Each kind is closed as the
// Coordinator records it and open as it is read: a kind a later version adds
// decodes to `unknown`, and so do a trust level, a state or a checks state
// within a known kind, kept as their text.

const decisionFields = {
  workstreamId: WorkstreamId,
  decisionId: EntryId,
  /** Who disputed or superseded it, or the checker that found it upended. */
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

/**
 * A check found that a later turn upended the approved decision, which is now
 * stale (evidence-pointers-jira 0003). `author` is the checker's agent,
 * `checkId` its check, `turn` the turn that upended it and `reason` the
 * checker's.
 */
const DecisionStale = Schema.Struct({
  type: Schema.Literal("decision_stale"),
  ...decisionFields,
  checkId: EntryId,
  turn: EntrySession,
  reason: NonEmptyMarkdown
})
export type DecisionStale = typeof DecisionStale.Type

/** What happened to a decision: a person disputed or superseded it. */
export const DecisionEvent = Schema.Union([DecisionDisputed, DecisionSuperseded])
export type DecisionEvent = typeof DecisionEvent.Type

/**
 * Who did it at the forge (0005): their login on the provider and how far the
 * forge vouches for them on that repository. Every outside event has one. A
 * login is null only when the forge names no one, and then the author is
 * `unvouched`.
 *
 * `member` is who that is among the Coordinator's members, whose trust is
 * `engineer` (team-coordinator 0007). An `engineer` without one is the account
 * of the Coordinator's own token, which no machine reported as its member's;
 * Coordinators before 0.9.0 name no one.
 */
const forgeAuthor = <Trust extends Schema.Top>(trust: Trust) =>
  Schema.Struct({
    provider: ForgeProvider,
    login: Schema.NullOr(ForgeLogin),
    trust,
    member: Schema.optionalKey(NamedMember)
  })

/** The author of an outside event, as the Coordinator records it. */
export const ForgeAuthor = forgeAuthor(KnownForgeTrust).check(
  Schema.makeFilter(({ login, trust, member }) => {
    if (login === null && trust !== "unvouched")
      return { path: ["trust"], issue: "An author the forge does not name is unvouched" }
    return member !== undefined && trust !== "engineer"
      ? { path: ["trust"], issue: "A member is trusted as the engineer" }
      : undefined
  })
)
export type ForgeAuthor = typeof ForgeAuthor.Type

const forgeEvents = <
  Author extends Schema.Top,
  State extends Schema.Top,
  Checks extends Schema.Top
>(
  author: Author,
  state: State,
  checks: Checks
) => {
  // The workstream of the subscription that routed it, the item, by its
  // address, and who did it.
  const fields = { workstreamId: WorkstreamId, item: ForgeItemRef, author }
  return [
    /**
     * A pull request or issue was opened, closed or merged; or a Jira issue's
     * status changed, `status` naming the new one, its state open or closed
     * by the status's category (evidence-pointers-jira 0013).
     */
    Schema.Struct({
      type: Schema.Literal("forge_state_changed"),
      ...fields,
      state,
      status: Schema.optionalKey(ForgeStatusName)
    }),
    /** A comment was added; `body` is the author's. */
    Schema.Struct({
      type: Schema.Literal("forge_comment_added"),
      ...fields,
      commentId: Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(200)),
      commentUrl: Schema.optionalKey(
        Schema.NonEmptyString.check(wellFormed, Schema.isMaxLength(maxLinkTargetLength))
      ),
      body: Markdown
    }),
    /** New commits were pushed to a pull request: its head is now `headSha`. */
    Schema.Struct({ type: Schema.Literal("forge_commits_pushed"), ...fields, headSha: CommitSha }),
    /**
     * The combined state of the checks on a pull request's head or a commit
     * changed. The author is the check's app.
     */
    Schema.Struct({
      type: Schema.Literal("forge_checks_changed"),
      ...fields,
      headSha: Schema.optionalKey(CommitSha),
      checks
    })
  ] as const
}

const writtenForge = forgeEvents(ForgeAuthor, KnownForgeItemState, KnownForgeCheckState)
const readForge = forgeEvents(forgeAuthor(ForgeTrust), ForgeItemState, ForgeCheckState)

/** A change at a forge, as the Coordinator records it. */
export const ForgeEvent = Schema.Union(writtenForge)
export type ForgeEvent = typeof ForgeEvent.Type

/** Every event the Coordinator records: closed. */
export const KnownAgentEvent = Schema.Union([
  DecisionDisputed,
  DecisionSuperseded,
  DecisionStale,
  ...writtenForge
])
export type KnownAgentEvent = typeof KnownAgentEvent.Type

/** Every kind of event the Coordinator records: what a workflow can start on (workflows 0004). */
export const agentEventKinds = KnownAgentEvent.members.map((event) => event.fields.type.literal)
export type AgentEventKind = KnownAgentEvent["type"]

const ReadAgentEvent = Schema.Union([
  DecisionDisputed,
  DecisionSuperseded,
  DecisionStale,
  ...readForge
])

/** An event as it is read. Open: one that a later version adds decodes to `unknown`. */
export const AgentEvent = Schema.Union([
  ReadAgentEvent,
  unknownType(ReadAgentEvent.members.map((event) => event.fields.type.literal))
])
export type AgentEvent = typeof AgentEvent.Type

const KnownOrigin = Schema.Struct({ type: Schema.Literal("event"), event: AgentEvent })

/** What started a workflow's run (workflows 0004). */
export const WorkflowTriggerInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("event"), event: AgentEvent }),
  Schema.Struct({
    type: Schema.Literal("decisions_written"),
    sessionId: SessionId,
    turn: Schema.Natural,
    decisions: Schema.Array(EntryId)
  }),
  // The engineer started it, with `StartWorkflowRun`'s key: a client whose reply
  // was lost knows its run by it.
  Schema.Struct({ type: Schema.Literal("manual"), key: IdempotencyKey })
])
export type WorkflowTriggerInput = typeof WorkflowTriggerInput.Type
/** As it is read, open. */
export const WorkflowTrigger = Schema.Union([
  WorkflowTriggerInput,
  unknownType(["event", "decisions_written", "manual"])
])
export type WorkflowTrigger = typeof WorkflowTrigger.Type

/**
 * Where a prompt came from, when it was not the engineer's own words: an
 * event, which a client shows as a card, or a workflow's step. The first
 * prompt a step sends to a new session has what started the run as `trigger`,
 * and the first block of its content is that trigger as the agent is told it
 * (workflows 0015): a client shows the trigger in its place. Open, as the
 * event is.
 */
export const PromptOrigin = Schema.Union([
  KnownOrigin,
  Schema.Struct({
    type: Schema.Literal("workflow"),
    step: WorkflowStepOrigin,
    trigger: Schema.optionalKey(WorkflowTrigger)
  }),
  unknownType(["event", "workflow"])
])
export type PromptOrigin = typeof PromptOrigin.Type

/** The event a prompt held, whether it came to the session or started its run. */
export const promptEvent = (origin: PromptOrigin | undefined): AgentEvent | undefined => {
  if (origin?.type === "event") return origin.event
  return origin?.type === "workflow" && origin.trigger?.type === "event"
    ? origin.trigger.event
    : undefined
}
