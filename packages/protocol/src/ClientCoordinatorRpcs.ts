import {
  ExportWorkstreamInput,
  FinishWorkstreamImportInput,
  ImportWorkstreamPageInput,
  TransferPage,
  WorkflowExportPin,
  WorkstreamImportReceipt,
  WorkstreamTransferId,
  WorkstreamTransferRefused
} from "./WorkstreamTransfer.ts"
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { ChangeCursor, ChangeEnvelope, ChangePage, ChangeRange } from "./Change.ts"
import {
  CheckerSubscriptionForbidden,
  ForgeItemNotRecognised,
  EventDeliveryConflict,
  EventNotFound,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  NotSessionWorkstream,
  ReviewConflict,
  SessionNotAttached,
  SubscriptionNotFound,
  WorkflowNotFound,
  WorkstreamNotFound
} from "./CoordinatorErrors.ts"
import { CoordinatorHealth } from "./Health.ts"
import {
  EventId,
  InvitationId,
  MachineId,
  MemberId,
  SessionId,
  SubscriptionId,
  WorkflowId,
  WorkstreamId
} from "./Ids.ts"
import {
  ForgeTokenInput,
  ForgeTokenRejected,
  HostWithoutToken,
  Integration,
  IntegrationKey
} from "./Integration.ts"
import { SessionClosed, SessionNotFound, StoreError } from "./ManagerErrors.ts"
import { EventRecord, Subscription, SubscriptionTargetInput } from "./Subscription.ts"
import {
  Invitation,
  InvitationCode,
  Machine,
  Member,
  MemberRole,
  TeamIdentity,
  TeamAccessDenied,
  TeamRecordNotFound
} from "./Team.ts"
import { TranscriptPage, TranscriptRange, TranscriptUpdate } from "./Transcript.ts"
import { Workflow, WorkflowVersion } from "./Workflow.ts"
import {
  AgentName,
  Attachment,
  Entry,
  KnownWorkstreamStage,
  LinkInputs,
  CoordinatorIdempotencyKey,
  Markdown,
  PersonEntryInput,
  WorkflowVersionNumber,
  Workstream,
  WorkstreamTitle
} from "./Workstream.ts"

// How a client knows that its feed has caught up with something it did
// (repo-scaffolding 0022): a write answers with the cursor of its last change
// in the log, and a client shows its own guess until the feed has passed it.
// A retry with the same idempotency key answers as the first call did.
//
// Every write takes an idempotency key, scoped to the member who made it.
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
  Rpc.make("Health", { payload: Schema.Void, success: CoordinatorHealth, error: Schema.Never }),
  Rpc.make("Shutdown", {
    payload: Schema.Void,
    success: Schema.Struct({}),
    error: TeamAccessDenied
  })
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
  //
  // With `tellAgent`, a review that disputes, or a decision that supersedes,
  // records a `decision_disputed` or `decision_superseded` event in the same
  // transaction, for each live subscriber of each decision it disputes or
  // supersedes (events-integrations 0003). Without it, or for any other
  // entry, no session's event is recorded. An enabled workflow that follows
  // the workstream has its event either way (workflows 0009).
  Rpc.make("WriteEntry", {
    payload: {
      workstreamId: WorkstreamId,
      entry: PersonEntryInput,
      idempotencyKey: CoordinatorIdempotencyKey,
      seenThrough: Schema.optionalKey(Schema.Natural),
      tellAgent: Schema.optionalKey(Schema.Boolean)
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
  Rpc.make("ReadTranscript", {
    payload: TranscriptRange,
    success: Schema.Struct({
      ...TranscriptPage.fields,
      changeLogId: Schema.optionalKey(Schema.String)
    }),
    error: Schema.Union([SessionNotFound, StoreError])
  }),
  // Replays strictly after afterCursor, then waits for new committed updates.
  Rpc.make("TranscriptUpdates", {
    payload: { sessionId: SessionId, afterCursor: TranscriptRange.fields.afterCursor },
    stream: true,
    success: TranscriptUpdate,
    error: Schema.Union([SessionNotFound, StoreError])
  }),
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

// What the engineer does with what sessions follow (events-integrations 0002,
// 0003): every change is in the log, as `subscription` and `event` changes.
const SubscriptionRpcs = RpcGroup.make(
  // Has the session follow a decision or a forge item in the workstream it is
  // in now. A target it follows already answers with that subscription and
  // the cursor that made it. A checker session is never a subscriber, and a
  // closed one never again (`SessionClosed`).
  Rpc.make("Subscribe", {
    payload: {
      sessionId: SessionId,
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
  // Ends any session's subscription. One ended already answers as it is. An
  // enabled workflow's ends with the workflow, not here
  // (`SubscriptionNotFound`).
  Rpc.make("Unsubscribe", {
    payload: { subscriptionId: SubscriptionId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ subscription: Subscription, ...Logged }),
    error: Schema.Union([SubscriptionNotFound, IdempotencyKeyReused, StoreError])
  }),
  // Puts away an event that was not delivered. One dismissed already answers
  // as it is; any other delivery is refused with `EventDeliveryConflict`.
  Rpc.make("DismissEvent", {
    payload: { eventId: EventId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ record: EventRecord, ...Logged }),
    error: Schema.Union([EventNotFound, EventDeliveryConflict, IdempotencyKeyReused, StoreError])
  })
)

// The engineer's tokens for GitHub, Gitea and Jira sites (events-integrations
// 0004, evidence-pointers-jira 0014). A
// token is sent once, checked with the provider, and kept by the Coordinator
// in its private data directory; no call returns it. They are not in the log.
const IntegrationRpcs = RpcGroup.make(
  // Checks the token with the provider's "who am I" call, then keeps it with
  // the login it names, in place of the host's last one, and polls the host
  // with it. A token the provider does not take is not kept.
  Rpc.make("SetForgeToken", {
    payload: ForgeTokenInput,
    success: Schema.Struct({ integration: Integration }),
    error: Schema.Union([ForgeTokenRejected, StoreError])
  }),
  // Forgets the host's token and stops polling it. None kept answers as well.
  Rpc.make("RemoveForgeToken", {
    payload: IntegrationKey,
    success: Schema.Struct({}),
    error: StoreError
  }),
  // Every host with a token, how its polling goes, and the hosts that items
  // followed or linked from a decision use but that have no token: their
  // links have no metadata until they get one.
  Rpc.make("ListIntegrations", {
    payload: {},
    success: Schema.Struct({
      integrations: Schema.Array(Integration),
      hostsWithoutToken: Schema.Array(HostWithoutToken)
    }),
    error: StoreError
  })
)

// The library of workflows (workflows 0002), which agents write: every
// version is in the log too, as a `workflow_version` change.
const WorkflowRpcs = RpcGroup.make(
  Rpc.make("ListWorkflows", {
    payload: {},
    success: Schema.Struct({ workflows: Schema.Array(Workflow) }),
    error: StoreError
  }),
  // The latest version unless one is named.
  Rpc.make("GetWorkflow", {
    payload: { workflowId: WorkflowId, version: Schema.optionalKey(WorkflowVersionNumber) },
    success: Schema.Struct({ workflow: Workflow, version: WorkflowVersion }),
    error: Schema.Union([WorkflowNotFound, StoreError])
  })
)

const TeamWriteError = Schema.Union([
  TeamAccessDenied,
  TeamRecordNotFound,
  IdempotencyKeyReused,
  StoreError
])

const TeamRpcs = RpcGroup.make(
  Rpc.make("ListMembers", {
    payload: {},
    success: Schema.Struct({
      members: Schema.Array(Member),
      machines: Schema.Array(Machine),
      self: Schema.optionalKey(TeamIdentity),
      localMemberId: Schema.optionalKey(MemberId)
    }),
    error: Schema.Union([TeamAccessDenied, StoreError])
  }),
  Rpc.make("Invite", {
    // A name invites a new member. Omit it to enrol another machine of one's own.
    payload: { name: Schema.optionalKey(AgentName), idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({
      invitation: Invitation,
      code: Schema.optionalKey(InvitationCode),
      ...Logged
    }),
    error: TeamWriteError
  }),
  Rpc.make("WithdrawInvitation", {
    payload: { invitationId: InvitationId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ invitation: Invitation, ...Logged }),
    error: TeamWriteError
  }),
  Rpc.make("ChangeMemberRole", {
    payload: { memberId: MemberId, role: MemberRole, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ member: Member, ...Logged }),
    error: TeamWriteError
  }),
  Rpc.make("RevokeMachine", {
    payload: { machineId: MachineId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ machine: Machine, ...Logged }),
    error: TeamWriteError
  }),
  Rpc.make("RevokeMember", {
    payload: { memberId: MemberId, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ member: Member, ...Logged }),
    error: TeamWriteError
  }),
  Rpc.make("RenameSelf", {
    payload: { name: AgentName, idempotencyKey: CoordinatorIdempotencyKey },
    success: Schema.Struct({ member: Member, ...Logged }),
    error: TeamWriteError
  })
)

const TransferRpcs = RpcGroup.make(
  Rpc.make("RecordSoloWorkflowExportPins", {
    payload: { pins: Schema.Array(WorkflowExportPin).check(Schema.isMaxLength(100)) },
    success: Schema.Struct({}),
    error: Schema.Union([TeamAccessDenied, StoreError])
  }),
  Rpc.make("ExportWorkstream", {
    payload: ExportWorkstreamInput,
    success: TransferPage,
    error: Schema.Union([WorkstreamNotFound, WorkstreamTransferRefused, StoreError])
  }),
  Rpc.make("ImportWorkstreamPage", {
    payload: ImportWorkstreamPageInput,
    success: Schema.Struct({}),
    error: Schema.Union([WorkstreamTransferRefused, StoreError])
  }),
  Rpc.make("CancelWorkstreamImport", {
    payload: { transferId: WorkstreamTransferId },
    success: Schema.Struct({}),
    error: StoreError
  }),
  Rpc.make("FinishWorkstreamImport", {
    payload: FinishWorkstreamImportInput,
    success: WorkstreamImportReceipt,
    error: Schema.Union([WorkstreamTransferRefused, StoreError])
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
 * entries, the sessions in them, what they follow and the events recorded for
 * them, the integrations with forges, the library of workflows, and the log
 * of changes.
 */
export const ClientCoordinatorRpcs = HealthRpcs.merge(
  WorkstreamRpcs,
  SessionRpcs,
  SubscriptionRpcs,
  IntegrationRpcs,
  WorkflowRpcs,
  TeamRpcs,
  ChangeRpcs,
  TransferRpcs
)
