import { Schema } from "effect"
import {
  EnablementId,
  EntryId,
  EventId,
  SessionId,
  SubscriptionId,
  WorkflowId,
  WorkstreamId
} from "./Ids.ts"
import { AgentName, EntrySession, NamedMember, WorkflowVersionNumber } from "./Workstream.ts"

// The Workstream Coordinator's errors. A store failure is the shared
// `StoreError` (`ManagerErrors.ts`): only the operation and the kind of
// failure cross the wire.

export class WorkstreamNotFound extends Schema.TaggedError<
  WorkstreamNotFound,
  { readonly brand: unique symbol }
>()("WorkstreamNotFound", { workstreamId: WorkstreamId }) {}

/** A new decision's source trust does not match its authority. */
export class InvalidDecisionSourceTrust extends Schema.TaggedError<
  InvalidDecisionSourceTrust,
  { readonly brand: unique symbol }
>()("InvalidDecisionSourceTrust", { message: Schema.String }) {}

/**
 * A reference in a review, supersede, check or evidence is not a decision of
 * the same workstream that is already in the log, or not one it may name:
 * a check's result names one outside the checked session or turn; evidence
 * one that is not the session's, or not of its turn, or for a late one not
 * of an earlier turn (`outside_turn`), or one that another evidence entry
 * lists already (`already_evidenced`); evidence that leaves out a decision of
 * its turn names it as `unlisted`; and a stale verdict one that is not
 * approved (`not_approved`), already stale (`stale`), or written by the
 * checked session in the checked turn or after it, which cannot have upended
 * it (`not_before_checked_turn`).
 */
export class InvalidDecisionReference extends Schema.TaggedError<
  InvalidDecisionReference,
  { readonly brand: unique symbol }
>()("InvalidDecisionReference", {
  entryId: EntryId,
  problem: Schema.Literals([
    "missing",
    "not_a_decision",
    "other_workstream",
    "outside_checked_turn",
    "not_before_checked_turn",
    "outside_turn",
    "unlisted",
    "already_evidenced",
    "not_approved",
    "stale"
  ])
}) {}

/**
 * The session's turn has its evidence already, in `entryId`: a turn has one
 * evidence entry at most (evidence-pointers-jira 0007). Nothing was written.
 */
export class TurnEvidenceExists extends Schema.TaggedError<
  TurnEvidenceExists,
  { readonly brand: unique symbol }
>()("TurnEvidenceExists", { turn: EntrySession, entryId: EntryId }) {}

/**
 * Evidence or a pointer names the turn of another session than the one that
 * writes it, or a turn after the one it is written in
 * (evidence-pointers-jira 0002, 0004). Nothing was written.
 */
export class NotSessionTurn extends Schema.TaggedError<
  NotSessionTurn,
  { readonly brand: unique symbol }
>()("NotSessionTurn", { sessionId: SessionId, turn: EntrySession }) {}

/**
 * The session is another machine's: a session belongs for good to the machine
 * whose Agent Manager first told the Coordinator of it, and only that machine
 * writes for it (team-coordinator 0004). Nothing was written.
 */
export class SessionNotOnMachine extends Schema.TaggedError<
  SessionNotOnMachine,
  { readonly brand: unique symbol }
>()("SessionNotOnMachine", { sessionId: SessionId }) {}

/** The Agent Manager has not declared this session a checker. */
export class SessionNotChecker extends Schema.TaggedError<
  SessionNotChecker,
  { readonly brand: unique symbol }
>()("SessionNotChecker", { sessionId: SessionId }) {}

/** A checker session's only agent write is a check. */
export class CheckerWriteForbidden extends Schema.TaggedError<
  CheckerWriteForbidden,
  { readonly brand: unique symbol }
>()("CheckerWriteForbidden", { sessionId: SessionId }) {}

export class SessionNotAttached extends Schema.TaggedError<
  SessionNotAttached,
  { readonly brand: unique symbol }
>()("SessionNotAttached", { sessionId: SessionId }) {}

/** The session is in a workstream already, and the call is only for one that is not. */
export class SessionAlreadyAttached extends Schema.TaggedError<
  SessionAlreadyAttached,
  { readonly brand: unique symbol }
>()("SessionAlreadyAttached", { sessionId: SessionId, workstreamId: WorkstreamId }) {}

/**
 * An agent's write names a workstream that its session is not in: an agent
 * writes only to its own session's workstream (0003). `current` is the one the
 * session is in now.
 */
export class NotSessionWorkstream extends Schema.TaggedError<
  NotSessionWorkstream,
  { readonly brand: unique symbol }
>()("NotSessionWorkstream", {
  sessionId: SessionId,
  workstreamId: WorkstreamId,
  current: WorkstreamId
}) {}

/**
 * A review by the engineer that a person's review of the same decisions,
 * committed after the log position the engineer had seen (`seenThrough`),
 * overtook: writing it would put the older verdict over the newer one
 * (decision-review 0016). Nothing was written; the engineer reviews anew.
 */
export class ReviewConflict extends Schema.TaggedError<
  ReviewConflict,
  { readonly brand: unique symbol }
>()("ReviewConflict", { decisionIds: Schema.Array(EntryId) }) {}

/** The idempotency key was first used for a different call. */
export class IdempotencyKeyReused extends Schema.TaggedError<
  IdempotencyKeyReused,
  { readonly brand: unique symbol }
>()("IdempotencyKeyReused", { operation: Schema.String }) {}

/** A checker session is never a subscriber (events-integrations 0002, 0003). */
export class CheckerSubscriptionForbidden extends Schema.TaggedError<
  CheckerSubscriptionForbidden,
  { readonly brand: unique symbol }
>()("CheckerSubscriptionForbidden", { sessionId: SessionId }) {}

/**
 * The address is not an item the Coordinator reads: a Jira issue's form at a
 * host that is not a Jira site it knows (evidence-pointers-jira 0013).
 * Nothing was written.
 */
export class ForgeItemNotRecognised extends Schema.TaggedError<
  ForgeItemNotRecognised,
  { readonly brand: unique symbol }
>()("ForgeItemNotRecognised", { url: Schema.String }) {}

/**
 * No such subscription; or not one a session has, which only the Agent
 * Manager ends with its workflow (workflows 0009); or, on the manager group,
 * not the session's own.
 */
export class SubscriptionNotFound extends Schema.TaggedError<
  SubscriptionNotFound,
  { readonly brand: unique symbol }
>()("SubscriptionNotFound", { subscriptionId: SubscriptionId }) {}

/** No such event: or, on the manager group, not one for the session or enablement named. */
export class EventNotFound extends Schema.TaggedError<
  EventNotFound,
  { readonly brand: unique symbol }
>()("EventNotFound", { eventId: EventId }) {}

/**
 * The event's delivery is not where the call needs it: a report for an event
 * already reported otherwise or dismissed, or a dismissal of one that is not
 * undelivered. `delivery` is its delivery's type now. Nothing was written.
 */
export class EventDeliveryConflict extends Schema.TaggedError<
  EventDeliveryConflict,
  { readonly brand: unique symbol }
>()("EventDeliveryConflict", { eventId: EventId, delivery: Schema.String }) {}

/** No such workflow in the library, or it has no such version. */
export class WorkflowNotFound extends Schema.TaggedError<
  WorkflowNotFound,
  { readonly brand: unique symbol }
>()("WorkflowNotFound", {
  workflowId: WorkflowId,
  version: Schema.optionalKey(WorkflowVersionNumber)
}) {}

/**
 * Another workflow has the name, compared in lower case. Nothing
 * was written: a new version of it is written by its id.
 */
export class WorkflowNameTaken extends Schema.TaggedError<
  WorkflowNameTaken,
  { readonly brand: unique symbol }
>()("WorkflowNameTaken", { workflowName: Schema.String, workflowId: WorkflowId }) {}

/**
 * A new version was based on one that is no longer the latest, whose changes
 * it would drop. Nothing was written.
 */
export class WorkflowVersionConflict extends Schema.TaggedError<
  WorkflowVersionConflict,
  { readonly brand: unique symbol }
>()("WorkflowVersionConflict", {
  workflowId: WorkflowId,
  latestVersion: WorkflowVersionNumber
}) {}

/** No event starts this version, so it has nothing to follow (workflows 0004). */
export class WorkflowFollowsNothing extends Schema.TaggedError<
  WorkflowFollowsNothing,
  { readonly brand: unique symbol }
>()("WorkflowFollowsNothing", { workflowId: WorkflowId, version: WorkflowVersionNumber }) {}

/** The enablement was disabled, and follows nothing again: enabling anew makes another. */
export class EnablementDisabled extends Schema.TaggedError<
  EnablementDisabled,
  { readonly brand: unique symbol }
>()("EnablementDisabled", { enablementId: EnablementId }) {}

/**
 * The enablement is another machine's (`other_manager`), whose Agent Manager
 * alone writes for it, or of another workflow: it keeps both for good. Nothing
 * was written.
 */
export class EnablementMismatch extends Schema.TaggedError<
  EnablementMismatch,
  { readonly brand: unique symbol }
>()("EnablementMismatch", {
  enablementId: EnablementId,
  problem: Schema.Literals(["other_manager", "other_workflow"])
}) {}

/**
 * An enablement that follows the workstream for the workflow already: the member
 * who enabled it and the machine's label, which the Coordinator's own machine
 * has none of. `replaceable` says that the caller may put its own in its place:
 * it is of the caller's machine, or of one that was revoked.
 */
export const HeldWorkflow = Schema.Struct({
  enablementId: EnablementId,
  holder: Schema.Struct({ member: NamedMember, machine: Schema.optionalKey(AgentName) }),
  replaceable: Schema.Boolean
})
export type HeldWorkflow = typeof HeldWorkflow.Type

/**
 * Other enablements of the workflow follow that workstream, and one event would
 * run it more than once (team-coordinator 0007). They are all in `held`, nearly
 * always one: the caller takes their place by naming them all (`replaces`), if
 * each is replaceable. Nothing was written.
 */
export class WorkflowAlreadyEnabled extends Schema.TaggedError<
  WorkflowAlreadyEnabled,
  { readonly brand: unique symbol }
>()("WorkflowAlreadyEnabled", {
  workflowId: WorkflowId,
  workstreamId: WorkstreamId,
  held: Schema.NonEmptyArray(HeldWorkflow)
}) {}

/**
 * Another report of the machine's forge accounts was kept meanwhile, or this one
 * came late: `revision` is that of the report kept, 0 before the first. Nothing
 * was written.
 */
export class ForgeAccountsRevisionConflict extends Schema.TaggedError<
  ForgeAccountsRevisionConflict,
  { readonly brand: unique symbol }
>()("ForgeAccountsRevisionConflict", { revision: Schema.Natural }) {}

/**
 * The enablement moved meanwhile, or the call came late: `revision` is where
 * it is now, 0 when the Coordinator has not seen it. Nothing was written.
 */
export class EnablementRevisionConflict extends Schema.TaggedError<
  EnablementRevisionConflict,
  { readonly brand: unique symbol }
>()("EnablementRevisionConflict", { enablementId: EnablementId, revision: Schema.Natural }) {}

/**
 * A run's pointer says it did what cannot be done to the item, such as a Jira
 * transition of a GitHub issue (workflows 0010). Nothing was written.
 */
export class WorkflowActionNotOnItem extends Schema.TaggedError<
  WorkflowActionNotOnItem,
  { readonly brand: unique symbol }
>()("WorkflowActionNotOnItem", { action: Schema.String, url: Schema.String }) {}
