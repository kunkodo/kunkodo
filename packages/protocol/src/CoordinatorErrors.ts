import { Schema } from "effect"
import { EntryId, SessionId, WorkstreamId } from "./Ids.ts"

// The Workstream Coordinator's errors. A store failure is the shared
// `StoreError` (`ManagerErrors.ts`): only the operation and the kind of
// failure cross the wire.

export class WorkstreamNotFound extends Schema.TaggedError<
  WorkstreamNotFound,
  { readonly brand: unique symbol }
>()("WorkstreamNotFound", { workstreamId: WorkstreamId }) {}

/**
 * A review's target, or a decision's `supersedes`, is not a decision of the
 * same workstream that is already in the log.
 */
export class InvalidDecisionReference extends Schema.TaggedError<
  InvalidDecisionReference,
  { readonly brand: unique symbol }
>()("InvalidDecisionReference", {
  entryId: EntryId,
  problem: Schema.Literals(["missing", "not_a_decision", "other_workstream"])
}) {}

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

/** The idempotency key was first used for a different call. */
export class IdempotencyKeyReused extends Schema.TaggedError<
  IdempotencyKeyReused,
  { readonly brand: unique symbol }
>()("IdempotencyKeyReused", { operation: Schema.String }) {}
