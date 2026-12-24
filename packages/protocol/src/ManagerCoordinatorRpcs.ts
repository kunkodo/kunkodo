import { WorkflowExportPin } from "./WorkstreamTransfer.ts"
import { ForgeAccount, ForgeHost, maxForgeAccounts } from "./Integration.ts"
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChangeCursor } from "./Change.ts"
import {
  CheckerSubscriptionForbidden,
  ForgeItemNotRecognised,
  CheckerWriteForbidden,
  EventDeliveryConflict,
  EnablementDisabled,
  EnablementMismatch,
  EnablementRevisionConflict,
  EventNotFound,
  ForgeAccountsRevisionConflict,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  NotSessionTurn,
  NotSessionWorkstream,
  SessionAlreadyAttached,
  SessionNotAttached,
  SessionNotChecker,
  SessionNotOnMachine,
  SubscriptionNotFound,
  TurnEvidenceExists,
  WorkflowActionNotOnItem,
  WorkflowAlreadyEnabled,
  WorkflowFollowsNothing,
  WorkflowNameTaken,
  WorkflowNotFound,
  WorkflowVersionConflict,
  WorkstreamNotFound
} from "./CoordinatorErrors.ts"
import { ManagerCoordinatorHealth } from "./Health.ts"
import {
  EnablementId,
  EventId,
  ManagerId,
  SessionId,
  SubscriptionId,
  WorkflowId,
  WorkstreamId
} from "./Ids.ts"
import { SessionClosed, StoreError } from "./ManagerErrors.ts"
import {
  InvalidTranscriptBatch,
  TranscriptAttachment,
  TranscriptSession,
  UploadTranscriptInput
} from "./Transcript.ts"
import { Timestamp } from "./Session.ts"
import {
  DeliveryOutcome,
  EventRecord,
  Subscription,
  SubscriptionTargetInput,
  WorkflowDeliveryOutcome,
  WorkflowSubscriptionEndReason
} from "./Subscription.ts"
import { Workflow, WorkflowVersion } from "./Workflow.ts"
import { InvalidWorkflowDefinition } from "./WorkflowDefinition.ts"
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
  WorkflowPointerInput,
  WorkflowVersionNumber,
  Workstream,
  WorkstreamTitle
} from "./Workstream.ts"

// Every call but those for a workflow the engineer enabled (below) is made on
// behalf of a session that the Agent Manager names: for its agent, through the MCP server, or as it creates the session. What an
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
//   (events-integrations 0002);
// - it writes a version of a workflow in the library, which is in no
//   workstream, and a checker session never (workflows 0002).
//
// The calls for an enabled workflow name the enablement and the Agent Manager
// that made it, and act for the engineer, who enabled it: no agent reaches
// them (workflows 0002, 0004). Their idempotency keys are scoped to the
// enablement.
//
// Every write is for a session or an enablement of the machine that the
// connection proved, which the Coordinator checks in the write's transaction
// (team-coordinator 0004). The first write that names a session, or an
// enablement, makes it that machine's; on another machine's it fails with
// `SessionNotOnMachine` or `EnablementMismatch`. The reads are open to every
// machine, as they are to every member. A call's `managerId` says only how the
// Agent Manager names itself: the one its machine was enrolled with stands in
// its place, and nothing is allowed by it.
//
// Idempotency keys are scoped to the session. A retry answers as the first
// call did; a key used before for another call fails with
// `IdempotencyKeyReused`.
const Logged = { cursor: ChangeCursor }

const ReadError = Schema.Union([WorkstreamNotFound, StoreError])

const Started = Schema.Struct({ workstream: Workstream, attachment: Attachment, ...Logged })
const Written = Schema.Struct({ entry: Entry, ...Logged })
const enablementFields = {
  managerId: ManagerId,
  enablementId: EnablementId,
  idempotencyKey: CoordinatorIdempotencyKey
}
// A change of what an enablement follows. The Coordinator counts them: each
// one applied answers with the enablement's new `revision`, and takes the one
// the Agent Manager last had, 0 before the first. One that comes late, after
// another, is refused with `EnablementRevisionConflict` and changes nothing
// (workflows 0009). A lost answer is asked for again with the same key.
const enablementChangeFields = {
  ...enablementFields,
  workflowId: WorkflowId,
  expectedRevision: Schema.Natural
}
const enablementErrors = [
  EnablementDisabled,
  EnablementMismatch,
  EnablementRevisionConflict,
  IdempotencyKeyReused,
  StoreError
] as const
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
export const WriteWorkflowPointerInput = Schema.Struct({
  enablementId: EnablementId,
  workflowId: WorkflowId,
  version: WorkflowVersionNumber,
  workstreamId: WorkstreamId,
  entry: WorkflowPointerInput,
  idempotencyKey: CoordinatorIdempotencyKey
})
export type WriteWorkflowPointerInput = typeof WriteWorkflowPointerInput.Type

export const ManagerCoordinatorRpcs = RpcGroup.make(
  Rpc.make("IsWorkflowItemLinked", {
    payload: { workstreamId: WorkstreamId, address: Schema.String.check(Schema.isMaxLength(2048)) },
    success: Schema.Boolean,
    error: StoreError
  }),
  Rpc.make("ListJiraSites", {
    success: Schema.Struct({ hosts: Schema.Array(ForgeHost) })
  }),
  // The accounts that the write tokens of the connection's machine are for, in
  // place of all that it reported before (team-coordinator 0007): whoever acts
  // as one at a forge is that machine's member. Sent on each connection and as
  // the tokens change. The Coordinator counts a machine's reports, empty ones
  // too: each names the last one's `revision` and answers with its own. One
  // that comes late, after another, is refused with
  // `ForgeAccountsRevisionConflict`, which says what to send it with. So it
  // needs no key.
  Rpc.make("ReportForgeAccounts", {
    payload: {
      expectedRevision: Schema.Natural,
      accounts: Schema.Array(ForgeAccount).check(Schema.isMaxLength(maxForgeAccounts))
    },
    success: Schema.Struct({ revision: Schema.Natural }),
    error: Schema.Union([ForgeAccountsRevisionConflict, StoreError])
  }),
  // Only the connection's attached sessions, with their confirmed transcript heads.
  Rpc.make("ListTranscriptSessions", {
    payload: { afterSessionId: Schema.optionalKey(SessionId) },
    success: Schema.Struct({
      sessions: Schema.Array(TranscriptSession),
      changeLogId: Schema.String
    }),
    error: StoreError
  }),
  Rpc.make("TranscriptAttachments", {
    payload: { afterCursor: Schema.Natural },
    stream: true,
    success: TranscriptAttachment,
    error: StoreError
  }),
  Rpc.make("UploadTranscript", {
    payload: UploadTranscriptInput,
    success: Schema.Struct({ cursor: Schema.Natural }),
    error: Schema.Union([
      SessionNotOnMachine,
      SessionNotAttached,
      InvalidTranscriptBatch,
      StoreError
    ])
  }),
  Rpc.make("Health", { success: ManagerCoordinatorHealth }),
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
      SessionNotOnMachine,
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
    error: Schema.Union([IdempotencyKeyReused, SessionNotOnMachine, StoreError])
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
    error: Schema.Union([
      EventNotFound,
      EventDeliveryConflict,
      IdempotencyKeyReused,
      SessionNotOnMachine,
      StoreError
    ])
  }),
  // The events still pending for the connection's machine, each at the cursor
  // of the change that recorded it, after `afterCursor` (default 0): those in
  // the log, then each new one, live. They are its sessions', never another
  // machine's (team-coordinator 0018). Each comes as it is when it is read, and
  // one delivered, undelivered or dismissed by then, or for a session that
  // has become a checker, is passed over, so a reader that resumes from its own
  // cursor gets each event once it still needs handling. The Agent Manager
  // keeps the cursor, for the log that `Health` names on the same connection.
  // It does not end by itself.
  //
  // With `managerId`, whatever it is, the events of the workflows enabled on
  // the machine too, in the same order (workflows 0004). Without it none of a
  // workflow's: an Agent Manager from before workflows could not read one
  // (`EventRecord`). They stay pending.
  Rpc.make("Events", {
    payload: {
      afterCursor: Schema.optionalKey(Schema.Natural),
      managerId: Schema.optionalKey(ManagerId)
    },
    stream: true,
    success: EventEnvelope,
    error: StoreError
  }),
  // The library (workflows 0002), by name: each workflow as it is now.
  Rpc.make("ListWorkflows", {
    payload: {},
    success: Schema.Struct({ workflows: Schema.Array(Workflow) }),
    error: StoreError
  }),
  // A workflow and one of its versions, the latest unless one is named.
  Rpc.make("GetWorkflow", {
    payload: { workflowId: WorkflowId, version: Schema.optionalKey(WorkflowVersionNumber) },
    success: Schema.Struct({ workflow: Workflow, version: WorkflowVersion }),
    error: Schema.Union([WorkflowNotFound, StoreError])
  }),
  // Saves a definition the session's agent, named `agent`, wrote in the turn
  // given, as a new workflow, or as the next version of `versionOf`'s, which
  // `basedOn` must still be the latest of. The definition is sent as the
  // agent gave it: the Coordinator reads it (`readWorkflowDefinition`), and
  // says what is wrong with it. Saving runs nothing: the engineer enables a
  // version (0002).
  Rpc.make("WriteWorkflowVersion", {
    payload: {
      session: EntrySessionStamp,
      agent: AgentName,
      versionOf: Schema.optionalKey(
        Schema.Struct({ workflowId: WorkflowId, basedOn: WorkflowVersionNumber })
      ),
      definition: Schema.Json,
      idempotencyKey: CoordinatorIdempotencyKey
    },
    success: Schema.Struct({ workflow: Workflow, version: WorkflowVersion, ...Logged }),
    error: Schema.Union([
      CheckerWriteForbidden,
      InvalidWorkflowDefinition,
      WorkflowNotFound,
      WorkflowNameTaken,
      WorkflowVersionConflict,
      IdempotencyKeyReused,
      SessionNotOnMachine,
      StoreError
    ])
  }),
  // Has an enabled workflow follow the workstream it is enabled for, for the
  // event kinds that start the version, which the Coordinator reads from its
  // library (workflows 0004). An enablement follows one workstream: called
  // again for another version, its live subscription becomes that version's;
  // for another workstream, it ends as `workflow_moved` and a new one is made.
  // For what it follows already, it answers with that subscription, its last
  // cursor and the revision as it is. An enablement keeps its machine and its
  // workflow for good; the Agent Manager's name is only recorded.
  //
  // One enablement of a workflow follows a workstream at a time. While another
  // does, whoever's, this is refused with `WorkflowAlreadyEnabled`, which names
  // it and who has it. Only a call that `replaces` that very one, or every one
  // where there are more, puts its own in the place of them, which are then
  // disabled: each has to be the same machine's, or of a machine or member that
  // was revoked (team-coordinator 0024). An Agent Manager from before 0.11.0
  // names none, and so replaces none.
  Rpc.make("ReportWorkflowExportPin", {
    payload: WorkflowExportPin,
    success: Schema.Struct({}),
    error: Schema.Union([EnablementMismatch, StoreError])
  }),
  Rpc.make("SubscribeWorkflow", {
    payload: {
      ...enablementChangeFields,
      version: WorkflowVersionNumber,
      workstreamId: WorkstreamId,
      replaces: Schema.optionalKey(Schema.Array(EnablementId).check(Schema.isMaxLength(1000)))
    },
    success: Schema.Struct({
      subscription: Subscription,
      revision: Schema.Natural,
      ...Logged
    }),
    error: Schema.Union([
      ...enablementErrors,
      WorkflowAlreadyEnabled,
      WorkflowFollowsNothing,
      WorkflowNotFound,
      WorkstreamNotFound
    ])
  }),
  // Ends the enablement's live subscription and answers with it, or null when
  // it has none. A disabled enablement follows nothing again, one the
  // Coordinator has not seen included; disabling it again answers as it is.
  // Its events still pending are settled as undelivered for the same reason.
  Rpc.make("EndWorkflowSubscription", {
    payload: { ...enablementChangeFields, reason: WorkflowSubscriptionEndReason },
    success: Schema.Struct({
      revision: Schema.Natural,
      subscription: Schema.NullOr(Subscription),
      cursor: Schema.NullOr(ChangeCursor)
    }),
    error: Schema.Union(enablementErrors)
  }),
  // What became of an event for the enabled workflow: a run was durably
  // started, or none was and why. As `ReportEventDelivery` otherwise.
  Rpc.make("ReportWorkflowEventDelivery", {
    payload: { ...enablementFields, eventId: EventId, outcome: WorkflowDeliveryOutcome },
    success: Schema.Struct({ record: EventRecord, ...Logged }),
    error: Schema.Union([
      EnablementMismatch,
      EventNotFound,
      EventDeliveryConflict,
      IdempotencyKeyReused,
      StoreError
    ])
  }),
  // What a run of the enabled workflow wrote outside (workflows 0005), as an
  // entry of the workstream the run is for, authored as the workflow. The
  // enablement may have been disabled meanwhile, or follow nothing: the write
  // was made all the same. What was done must be something that is done to
  // such an item (`WorkflowActionNotOnItem`), and the enablement the run's
  // machine's and of the workflow (`EnablementMismatch`); one not seen before is
  // that machine's from then on.
  Rpc.make("WriteWorkflowPointer", {
    payload: WriteWorkflowPointerInput,
    success: Written,
    error: Schema.Union([
      EnablementMismatch,
      ForgeItemNotRecognised,
      WorkflowActionNotOnItem,
      WorkflowNotFound,
      WorkstreamNotFound,
      IdempotencyKeyReused,
      StoreError
    ])
  })
)
