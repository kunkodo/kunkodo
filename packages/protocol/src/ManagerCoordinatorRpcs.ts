import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChangeCursor } from "./Change.ts"
import {
  CheckerSubscriptionForbidden,
  ForgeItemNotRecognised,
  CheckerWriteForbidden,
  EventDeliveryConflict,
  EventNotFound,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  NotSessionTurn,
  NotSessionWorkstream,
  SessionAlreadyAttached,
  SessionNotAttached,
  SessionNotChecker,
  SubscriptionNotFound,
  TurnEvidenceExists,
  WorkstreamNotFound
} from "./CoordinatorErrors.ts"
import { HealthStatus } from "./Health.ts"
import { EventId, SessionId, SubscriptionId, WorkstreamId } from "./Ids.ts"
import { SessionClosed, StoreError } from "./ManagerErrors.ts"
import { Timestamp } from "./Session.ts"
import {
  DeliveryOutcome,
  EventRecord,
  Subscription,
  SubscriptionTargetInput
} from "./Subscription.ts"
import {
  AgentEntryInput,
  AgentName,
  Attachment,
  CheckEntryInput,
  Entry,
  EntrySessionStamp,
  EvidenceEntryInput,
  LinkInputs,
  PointerEntryInput,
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
// - a checker session can read and write checks in its workstream;
// - the Agent Manager writes an ordinary session's evidence and pointers to
//   its session's workstream, in the session's name;
// - it creates a workstream only for a session that has none, which attaches
//   the session;
// - it never edits a workstream, changes a stage, or moves or detaches a
//   session;
// - it subscribes its session only, to a decision or a forge item in its
//   session's workstream, and a checker session never
//   (events-integrations 0002).
//
// Idempotency keys are scoped to the session. A retry answers as the first
// call did; a key used before for another call fails with
// `IdempotencyKeyReused`.
const Logged = { cursor: ChangeCursor }

const ReadError = Schema.Union([WorkstreamNotFound, StoreError])

const Started = Schema.Struct({ workstream: Workstream, attachment: Attachment, ...Logged })
const Written = Schema.Struct({ entry: Entry, ...Logged })
const sessionWriteFields = {
  session: EntrySessionStamp,
  agent: AgentName,
  workstreamId: WorkstreamId,
  idempotencyKey: CoordinatorIdempotencyKey
}

/** An event, at the cursor of the change that recorded it. */
export const EventEnvelope = Schema.Struct({ cursor: ChangeCursor, record: EventRecord })
export type EventEnvelope = typeof EventEnvelope.Type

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
  // `detachedAt`, only when `workstream` is null: when the session was last
  // taken out of a workstream, or null if it never was. Coordinators before
  // 0.4.0 leave it out, so its absence says nothing (0028).
  Rpc.make("FindSessionWorkstream", {
    payload: { sessionId: SessionId },
    success: Schema.Struct({
      workstream: Schema.NullOr(Workstream),
      detachedAt: Schema.optionalKey(Schema.NullOr(Timestamp))
    }),
    error: StoreError
  }),
  // Written by the session's agent, named `agent`, in the turn given. It
  // names the workstream it means to write to, which must be the one the
  // session is in now: a session moved meanwhile does not take the entry with
  // it. A decision subscribes the session to it in the same transaction
  // (events-integrations 0002): the answer's cursor is that subscription's.
  // `session.unvouchedEvent` is the Agent Manager's stamp, never the agent's
  // (0005).
  Rpc.make("WriteSessionEntry", {
    payload: { ...sessionWriteFields, entry: AgentEntryInput },
    success: Written,
    error: Schema.Union([
      CheckerWriteForbidden,
      SessionNotAttached,
      NotSessionWorkstream,
      InvalidDecisionReference,
      InvalidDecisionSourceTrust,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // Written by a checker session's agent. A stale verdict names an approved
  // decision of the workstream that is not stale; each `upended` one records
  // a `decision_stale` event for every live follower of the decision, in the
  // same transaction (evidence-pointers-jira 0003): the answer's cursor is
  // the last of them.
  Rpc.make("WriteSessionCheck", {
    payload: { ...sessionWriteFields, entry: CheckEntryInput },
    success: Written,
    error: Schema.Union([
      SessionNotChecker,
      SessionNotAttached,
      NotSessionWorkstream,
      InvalidDecisionReference,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // The evidence of a turn of the session (evidence-pointers-jira 0002),
  // written by the Agent Manager in the session's name, `agent`: never by a
  // checker. Its turn is the session's own, not after the one it is written
  // in. A turn has one evidence entry (`TurnEvidenceExists`): its
  // `decisions` are every decision the session wrote in that workstream in
  // that turn, and its `lateDecisions` the session's of earlier turns that no
  // evidence lists yet (0007).
  Rpc.make("WriteSessionEvidence", {
    payload: { ...sessionWriteFields, entry: EvidenceEntryInput },
    success: Written,
    error: Schema.Union([
      CheckerWriteForbidden,
      SessionNotAttached,
      NotSessionWorkstream,
      NotSessionTurn,
      TurnEvidenceExists,
      InvalidDecisionReference,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // An outside action of the session's agent (evidence-pointers-jira 0004),
  // written by the Agent Manager in the session's name, `agent`: never by a
  // checker. The session follows the item it links, in the same transaction
  // (events-integrations 0002), unless it has closed: the answer's cursor is
  // that subscription's, or the entry's when it follows it already.
  Rpc.make("WriteSessionPointer", {
    payload: { ...sessionWriteFields, entry: PointerEntryInput },
    success: Written,
    error: Schema.Union([
      CheckerWriteForbidden,
      // An address at a host the Coordinator now reads otherwise, as a
      // Gitea's path at a host since added as a Jira site.
      ForgeItemNotRecognised,
      SessionNotAttached,
      NotSessionWorkstream,
      NotSessionTurn,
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
    error: Schema.Union([
      CheckerWriteForbidden,
      SessionAlreadyAttached,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // Attaches a session that is starting now, and is in no workstream, to an
  // existing workstream, as the client asked when it created the session. A
  // workstream in the backlog or done becomes active. Part of creating a
  // session: only the Agent Manager calls it, never for an agent (0013).
  Rpc.make("AttachStartedSession", {
    payload: {
      sessionId: SessionId,
      workstreamId: WorkstreamId,
      role: Schema.optionalKey(Schema.Literal("checker")),
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Started,
    error: Schema.Union([
      WorkstreamNotFound,
      SessionAlreadyAttached,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // Has the session follow a decision or a forge item in the workstream it is
  // in now, for its agent, named `agent`. A target it follows already answers
  // with that subscription and the cursor that made it. A closed session
  // follows nothing again (`SessionClosed`).
  Rpc.make("Subscribe", {
    payload: {
      sessionId: SessionId,
      agent: AgentName,
      target: SubscriptionTargetInput,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ subscription: Subscription, ...Logged }),
    error: Schema.Union([
      CheckerSubscriptionForbidden,
      ForgeItemNotRecognised,
      SessionClosed,
      SessionNotAttached,
      NotSessionWorkstream,
      InvalidDecisionReference,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // Ends one of the session's own subscriptions. One ended already answers as
  // it is. A checker has none, and is refused.
  Rpc.make("Unsubscribe", {
    payload: {
      sessionId: SessionId,
      subscriptionId: SubscriptionId,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ subscription: Subscription, ...Logged }),
    error: Schema.Union([
      CheckerSubscriptionForbidden,
      SubscriptionNotFound,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // The session's live subscriptions, oldest first. A checker has none, and
  // is refused.
  Rpc.make("ListSubscriptions", {
    payload: { sessionId: SessionId },
    success: Schema.Struct({ subscriptions: Schema.Array(Subscription) }),
    error: Schema.Union([CheckerSubscriptionForbidden, StoreError])
  }),
  // The session closed: ends every live subscription it has, as
  // `session_closed`, and answers with them and the cursor of the last
  // change, or null when it had none. The session follows nothing from then
  // on. It may be one the Coordinator has never seen, as when the Agent
  // Manager reports the sessions that closed while it was away.
  Rpc.make("EndSessionSubscriptions", {
    payload: { sessionId: SessionId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({
      subscriptions: Schema.Array(Subscription),
      cursor: Schema.NullOr(ChangeCursor)
    }),
    error: Schema.Union([IdempotencyKeyReused, StoreError])
  }),
  // What became of an event for the session (0003): handed to it, or not and
  // why. A report the event has already had answers as it is; another
  // outcome, or one for an event dismissed, is refused with
  // `EventDeliveryConflict`.
  Rpc.make("ReportEventDelivery", {
    payload: {
      sessionId: SessionId,
      eventId: EventId,
      outcome: DeliveryOutcome,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ record: EventRecord, ...Logged }),
    error: Schema.Union([EventNotFound, EventDeliveryConflict, IdempotencyKeyReused, StoreError])
  }),
  // The events still pending, for every session, each at the cursor of the
  // change that recorded it, after `afterCursor` (default 0): those in the
  // log, then each new one, live. Each comes as it is when it is read, and
  // one delivered, undelivered or dismissed by then, or for a session that
  // has become a checker, is passed over, so a
  // reader that resumes from its own cursor gets each event once it still
  // needs handling. The Agent Manager keeps the cursor, and delivers those of
  // the sessions it has (0003). It does not end by itself.
  Rpc.make("Events", {
    payload: { afterCursor: Schema.optionalKey(Schema.Natural) },
    stream: true,
    success: EventEnvelope,
    error: StoreError
  })
)
