import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import {
  IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  ReviewConflict,
  SessionNotAttached,
  WorkstreamNotFound
} from "./CoordinatorErrors.ts"
import { HealthStatus } from "./Health.ts"
import { SessionId, WorkstreamId } from "./Ids.ts"
import { StoreError } from "./ManagerErrors.ts"
import {
  Attachment,
  ChangeCursor,
  ChangeEnvelope,
  ChangePage,
  ChangeRange,
  Entry,
  KnownWorkstreamStage,
  LinkInputs,
  CoordinatorIdempotencyKey,
  Markdown,
  PersonEntryInput,
  Workstream,
  WorkstreamTitle
} from "./Workstream.ts"

// How a client knows that its feed has caught up with something it did
// (repo-scaffolding 0022): a write answers with the cursor of its last change
// in the log, and a client shows its own guess until the feed has passed it.
// A retry with the same idempotency key answers as the first call did.
//
// Every write takes an idempotency key, scoped to this group: the engineer's.
// A key used before for another call fails with `IdempotencyKeyReused`.
const Logged = { cursor: ChangeCursor }

const ReadError = Schema.Union([WorkstreamNotFound, StoreError])

const UpdateWorkstreamPayload = Schema.Struct({
  workstreamId: WorkstreamId,
  title: Schema.optionalKey(WorkstreamTitle),
  brief: Schema.optionalKey(Markdown),
  stage: Schema.optionalKey(KnownWorkstreamStage),
  links: Schema.optionalKey(LinkInputs),
  idempotencyKey: CoordinatorIdempotencyKey
}).check(
  Schema.makeFilter(
    ({ title, brief, stage, links }) =>
      title !== undefined ||
      brief !== undefined ||
      stage !== undefined ||
      links !== undefined ||
      "Expected a change"
  )
)

/** What every Coordinator answers first: see `ClientManagerRpcs`. */
const HealthRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never }),
  Rpc.make("Shutdown", { payload: Schema.Void, success: Schema.Struct({}), error: Schema.Never })
)

const WorkstreamRpcs = RpcGroup.make(
  Rpc.make("ListWorkstreams", {
    payload: {},
    success: Schema.Struct({ workstreams: Schema.Array(Workstream) }),
    error: StoreError
  }),
  // With the sessions in it, oldest attachment first.
  Rpc.make("GetWorkstream", {
    payload: { workstreamId: WorkstreamId },
    success: Schema.Struct({ workstream: Workstream, sessions: Schema.Array(Attachment) }),
    error: ReadError
  }),
  // Needs no session. In the backlog unless a stage is given.
  Rpc.make("CreateWorkstream", {
    payload: {
      title: WorkstreamTitle,
      brief: Schema.optionalKey(Markdown),
      stage: Schema.optionalKey(KnownWorkstreamStage),
      links: Schema.optionalKey(LinkInputs),
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ workstream: Workstream, ...Logged }),
    error: Schema.Union([IdempotencyKeyReused, StoreError])
  }),
  // Sets what is given, and keeps the rest. `links` replaces them all.
  Rpc.make("UpdateWorkstream", {
    payload: UpdateWorkstreamPayload,
    success: Schema.Struct({ workstream: Workstream, ...Logged }),
    error: Schema.Union([WorkstreamNotFound, IdempotencyKeyReused, StoreError])
  }),
  // In log order, which `deriveDecisionStates` needs.
  Rpc.make("ListEntries", {
    payload: { workstreamId: WorkstreamId },
    success: Schema.Struct({ entries: Schema.Array(Entry) }),
    error: ReadError
  }),
  // Written by the engineer: a note, a decision, or a review, which is how
  // a decision is approved or disputed. A review's targets, and a decision's
  // `supersedes`, are decisions of the same workstream. A review may say how
  // far the engineer had read the log (`seenThrough`): once a person's review
  // of one of its targets is committed after that, it is refused with
  // `ReviewConflict` (decision-review 0016). An older client omits it.
  Rpc.make("WriteEntry", {
    payload: {
      workstreamId: WorkstreamId,
      entry: PersonEntryInput,
      idempotencyKey: CoordinatorIdempotencyKey,
      seenThrough: Schema.optionalKey(Schema.Natural)
    },
    success: Schema.Struct({ entry: Entry, ...Logged }),
    error: Schema.Union([
      WorkstreamNotFound,
      InvalidDecisionReference,
      InvalidDecisionSourceTrust,
      ReviewConflict,
      IdempotencyKeyReused,
      StoreError
    ])
  })
)

const SessionRpcs = RpcGroup.make(
  // Attaches a session, or moves it from the workstream it is in. It leaves
  // the stage as it is: only a session's start makes a workstream active
  // (`ManagerCoordinatorRpcs`). In the workstream already, it changes nothing
  // and answers with the cursor that attached it.
  Rpc.make("AttachSession", {
    payload: {
      sessionId: SessionId,
      workstreamId: WorkstreamId,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ attachment: Attachment, ...Logged }),
    error: Schema.Union([WorkstreamNotFound, IdempotencyKeyReused, StoreError])
  }),
  Rpc.make("DetachSession", {
    payload: { sessionId: SessionId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct(Logged),
    error: Schema.Union([SessionNotAttached, IdempotencyKeyReused, StoreError])
  }),
  Rpc.make("FindSessionWorkstream", {
    payload: { sessionId: SessionId },
    success: Schema.Struct({ workstream: Schema.NullOr(Workstream) }),
    error: StoreError
  })
)

const ChangeRpcs = RpcGroup.make(
  // Both start strictly after `afterCursor` (default 0). The head covers the
  // whole log, even when the page is empty or limited.
  Rpc.make("ReadChanges", { payload: ChangeRange, success: ChangePage, error: StoreError }),
  // Replay, then continue live. Skip `type: "unknown"` while advancing the cursor.
  Rpc.make("Changes", {
    payload: { afterCursor: ChangeRange.fields.afterCursor },
    stream: true,
    success: ChangeEnvelope,
    error: StoreError
  })
)

/**
 * Client ↔ Workstream Coordinator (decision 0021): workstreams, their
 * entries, the sessions in them, and the log of changes.
 */
export const ClientCoordinatorRpcs = HealthRpcs.merge(WorkstreamRpcs, SessionRpcs, ChangeRpcs)
