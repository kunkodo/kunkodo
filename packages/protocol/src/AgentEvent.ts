import { Schema } from "effect"
import { unknownType } from "./Extensible.ts"
import {
  CommitSha,
  ForgeCheckState,
  ForgeItemRef,
  ForgeItemState,
  ForgeLogin,
  ForgeTrust,
  KnownForgeCheckState,
  KnownForgeItemState,
  KnownForgeTrust
} from "./Forge.ts"
import { EntryId, WorkstreamId } from "./Ids.ts"
import {
  Author,
  ForgeProvider,
  Markdown,
  maxLinkTargetLength,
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

/** What happened to a decision: a person disputed or superseded it. */
export const DecisionEvent = Schema.Union([DecisionDisputed, DecisionSuperseded])
export type DecisionEvent = typeof DecisionEvent.Type

/**
 * What a client sends with `SendEvent`: closed, as everything written is.
 * Only decision events: `SendEvent` leaves the protocol (0003).
 */
export const AgentEventInput = DecisionEvent
export type AgentEventInput = DecisionEvent

/**
 * Who did it at the forge (0005): their login on the provider and how far the
 * forge vouches for them on that repository. Every outside event has one. A
 * login is null only when the forge names no one, and then the author is
 * `unvouched`.
 */
const forgeAuthor = <Trust extends Schema.Top>(trust: Trust) =>
  Schema.Struct({ provider: ForgeProvider, login: Schema.NullOr(ForgeLogin), trust })

/** The author of an outside event, as the Coordinator records it. */
export const ForgeAuthor = forgeAuthor(KnownForgeTrust).check(
  Schema.makeFilter(({ login, trust }) =>
    login !== null || trust === "unvouched"
      ? undefined
      : { path: ["trust"], issue: "An author the forge does not name is unvouched" }
  )
)
export type ForgeAuthor = typeof ForgeAuthor.Type

const forgeEvents = <
  Author extends Schema.Top,
  State extends Schema.Top,
  Checks extends Schema.Top,
  Extra extends Schema.Struct.Fields
>(
  author: Author,
  state: State,
  checks: Checks,
  extra: Extra
) => {
  // The item, by its address, and who did it.
  const fields = { ...extra, item: ForgeItemRef, author }
  return [
    /** A pull request or issue was opened, closed or merged. */
    Schema.Struct({ type: Schema.Literal("forge_state_changed"), ...fields, state }),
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

// The workstream of the subscription that routed it.
const routed = { workstreamId: WorkstreamId }

const writtenForge = forgeEvents(ForgeAuthor, KnownForgeItemState, KnownForgeCheckState, routed)
const readForge = forgeEvents(forgeAuthor(ForgeTrust), ForgeItemState, ForgeCheckState, routed)

/** A change at a forge, as the Coordinator records it. */
export const ForgeEvent = Schema.Union(writtenForge)
export type ForgeEvent = typeof ForgeEvent.Type

/**
 * A change at a forge as the poller finds it, before it is routed: the
 * workstream is each subscription's.
 */
export const ForgeChange = Schema.Union(
  forgeEvents(ForgeAuthor, KnownForgeItemState, KnownForgeCheckState, {})
)
export type ForgeChange = typeof ForgeChange.Type

/** Every event the Coordinator records: closed. */
export const KnownAgentEvent = Schema.Union([DecisionDisputed, DecisionSuperseded, ...writtenForge])
export type KnownAgentEvent = typeof KnownAgentEvent.Type

const ReadAgentEvent = Schema.Union([DecisionDisputed, DecisionSuperseded, ...readForge])

/** An event as it is read. Open: one that a later version adds decodes to `unknown`. */
export const AgentEvent = Schema.Union([
  ReadAgentEvent,
  unknownType(ReadAgentEvent.members.map((event) => event.fields.type.literal))
])
export type AgentEvent = typeof AgentEvent.Type

const KnownOrigin = Schema.Struct({ type: Schema.Literal("event"), event: AgentEvent })

/**
 * Where a prompt came from, when it was not the engineer's own words: an
 * event, which a client shows as a card. Open, as the event is.
 */
export const PromptOrigin = Schema.Union([KnownOrigin, unknownType(["event"])])
export type PromptOrigin = typeof PromptOrigin.Type
