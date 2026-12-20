import { Schema } from "effect"
import { EntryId, SessionId, WorkstreamId } from "./Ids.ts"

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
 * A reference in a review, supersede or check is not a decision of the same
 * workstream that is already in the log.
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
    "outside_checked_turn"
  ])
}) {}

export class InvalidReportReference extends Schema.TaggedError<
  InvalidReportReference,
  { readonly brand: unique symbol }
>()("InvalidReportReference", {
  entryId: EntryId,
  problem: Schema.Literals(["missing", "not_a_report", "other_workstream"])
}) {}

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
