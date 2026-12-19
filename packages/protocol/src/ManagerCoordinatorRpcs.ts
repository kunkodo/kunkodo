import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import {
  IdempotencyKeyReused,
  InvalidDecisionReference,
  NotSessionWorkstream,
  SessionAlreadyAttached,
  SessionNotAttached,
  WorkstreamNotFound
} from "./CoordinatorErrors.ts"
import { HealthStatus } from "./Health.ts"
import { SessionId, WorkstreamId } from "./Ids.ts"
import { StoreError } from "./ManagerErrors.ts"
import {
  AgentEntryInput,
  AgentName,
  Attachment,
  ChangeCursor,
  Entry,
  EntrySession,
  LinkInputs,
  CoordinatorIdempotencyKey,
  Markdown,
  Workstream,
  WorkstreamTitle
} from "./Workstream.ts"

// Every call is made on behalf of a session that the Agent Manager names: for
// its agent, through the MCP server, or as it creates the session. What an
// agent may do is limited here, not only in the MCP server
// (workstream-coordinator-core 0003, 0013):
//
// - it reads any workstream;
// - it writes a note, a report or a decision only to its session's
//   workstream, and never a review;
// - it creates a workstream only for a session that has none, which attaches
//   the session;
// - it never edits a workstream, changes a stage, or moves or detaches a
//   session.
//
// Idempotency keys are scoped to the session. A retry answers as the first
// call did; a key used before for another call fails with
// `IdempotencyKeyReused`.
const Logged = { cursor: ChangeCursor }

const ReadError = Schema.Union([WorkstreamNotFound, StoreError])

const Started = Schema.Struct({ workstream: Workstream, attachment: Attachment, ...Logged })

/**
 * Agent Manager ↔ Workstream Coordinator (decision 0021). The Agent Manager
 * is always the client; the Coordinator never calls it.
 */
export const ManagerCoordinatorRpcs = RpcGroup.make(
  Rpc.make("Health", { success: HealthStatus }),
  Rpc.make("ListWorkstreams", {
    payload: { sessionId: SessionId },
    success: Schema.Struct({ workstreams: Schema.Array(Workstream) }),
    error: StoreError
  }),
  Rpc.make("GetWorkstream", {
    payload: { sessionId: SessionId, workstreamId: WorkstreamId },
    success: Schema.Struct({ workstream: Workstream, sessions: Schema.Array(Attachment) }),
    error: ReadError
  }),
  // In log order, which `deriveDecisionStates` needs.
  Rpc.make("ListEntries", {
    payload: { sessionId: SessionId, workstreamId: WorkstreamId },
    success: Schema.Struct({ entries: Schema.Array(Entry) }),
    error: ReadError
  }),
  Rpc.make("FindSessionWorkstream", {
    payload: { sessionId: SessionId },
    success: Schema.Struct({ workstream: Schema.NullOr(Workstream) }),
    error: StoreError
  }),
  // Written by the session's agent, named `agent`, in the turn given. It
  // names the workstream it means to write to, which must be the one the
  // session is in now: a session moved meanwhile does not take the entry with
  // it.
  Rpc.make("WriteSessionEntry", {
    payload: {
      session: EntrySession,
      agent: AgentName,
      workstreamId: WorkstreamId,
      entry: AgentEntryInput,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ entry: Entry, ...Logged }),
    error: Schema.Union([
      SessionNotAttached,
      NotSessionWorkstream,
      InvalidDecisionReference,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // A new workstream for a session that is in none, active at once, with the
  // session attached: as a session is created with a new workstream, or by
  // its agent.
  Rpc.make("CreateSessionWorkstream", {
    payload: {
      sessionId: SessionId,
      title: WorkstreamTitle,
      brief: Schema.optionalKey(Markdown),
      links: Schema.optionalKey(LinkInputs),
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Started,
    error: Schema.Union([SessionAlreadyAttached, IdempotencyKeyReused, StoreError])
  }),
  // Attaches a session that is starting now, and is in no workstream, to an
  // existing workstream, as the client asked when it created the session. A
  // workstream in the backlog or done becomes active. Part of creating a
  // session: only the Agent Manager calls it, never for an agent (0013).
  Rpc.make("AttachStartedSession", {
    payload: {
      sessionId: SessionId,
      workstreamId: WorkstreamId,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Started,
    error: Schema.Union([
      WorkstreamNotFound,
      SessionAlreadyAttached,
      IdempotencyKeyReused,
      StoreError
    ])
  })
)
