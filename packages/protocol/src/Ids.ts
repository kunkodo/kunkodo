import { Schema } from "effect"

const UUIDv7 = Schema.String.check(Schema.isUUID(7), Schema.isLowercased())

export const ProjectId = UUIDv7.pipe(Schema.brand("ProjectId"))
export type ProjectId = typeof ProjectId.Type

export const SessionId = UUIDv7.pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

// Workstreams and their entries (workstream-coordinator-core 0001). The
// Coordinator mints them; a session in a workstream is named by its `SessionId`.
export const WorkstreamId = UUIDv7.pipe(Schema.brand("WorkstreamId"))
export type WorkstreamId = typeof WorkstreamId.Type

export const EntryId = UUIDv7.pipe(Schema.brand("EntryId"))
export type EntryId = typeof EntryId.Type

// A session's subscriptions and the events recorded for them
// (events-integrations 0002, 0003). The Coordinator mints them.
export const SubscriptionId = UUIDv7.pipe(Schema.brand("SubscriptionId"))
export type SubscriptionId = typeof SubscriptionId.Type

export const EventId = UUIDv7.pipe(Schema.brand("EventId"))
export type EventId = typeof EventId.Type

// Workflows (workflows 0002, 0004). The Coordinator mints a workflow's id. An
// enablement's, the engineer enabling a workflow for a workstream, is its
// Agent Manager's to mint; a manager's id is its store's own.
export const WorkflowId = UUIDv7.pipe(Schema.brand("WorkflowId"))
export type WorkflowId = typeof WorkflowId.Type

export const EnablementId = UUIDv7.pipe(Schema.brand("EnablementId"))
export type EnablementId = typeof EnablementId.Type

/**
 * A Coordinator's change log: made with its database, and kept for as long as
 * the log is (team-coordinator 0004). A cursor means something only in the log
 * it was read from.
 */
export const ChangeLogId = UUIDv7.pipe(Schema.brand("ChangeLogId"))
export type ChangeLogId = typeof ChangeLogId.Type

export const MemberId = UUIDv7.pipe(Schema.brand("MemberId"))
export type MemberId = typeof MemberId.Type

export const MachineId = UUIDv7.pipe(Schema.brand("MachineId"))
export type MachineId = typeof MachineId.Type

export const InvitationId = UUIDv7.pipe(Schema.brand("InvitationId"))
export type InvitationId = typeof InvitationId.Type

export const ManagerId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,100}$/)).pipe(
  Schema.brand("ManagerId")
)
export type ManagerId = typeof ManagerId.Type

/**
 * A run, as its Agent Manager names it: from what triggered it, so that one
 * trigger is one run (workflows 0003).
 */
export const WorkflowRunId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_:.-]{1,200}$/)).pipe(
  Schema.brand("WorkflowRunId")
)
export type WorkflowRunId = typeof WorkflowRunId.Type

export const PermissionRequestId = UUIDv7.pipe(Schema.brand("PermissionRequestId"))
export type PermissionRequestId = typeof PermissionRequestId.Type

export const QuestionRequestId = UUIDv7.pipe(Schema.brand("QuestionRequestId"))
export type QuestionRequestId = typeof QuestionRequestId.Type

// Agent ids are unique only within their kind. Key messages by (kind, messageId).
// Kunkodo assigns the user subset.
export const MessageId = Schema.NonEmptyString.pipe(Schema.brand("MessageId"))
export type MessageId = typeof MessageId.Type

export const UserMessageId = MessageId.check(Schema.isUUID(7), Schema.isLowercased()).pipe(
  Schema.brand("UserMessageId")
)
export type UserMessageId = typeof UserMessageId.Type

export const ToolCallId = Schema.NonEmptyString.pipe(Schema.brand("ToolCallId"))
export type ToolCallId = typeof ToolCallId.Type

export const PlanId = Schema.NonEmptyString.pipe(Schema.brand("PlanId"))
export type PlanId = typeof PlanId.Type

// Unpaired surrogates are rejected: UTF-8 cannot hold them, so a store would
// turn different keys into the same one. With the `u` flag, the class matches
// only a surrogate that is not half of a pair.
export const IdempotencyKey = Schema.String.check(
  Schema.isBetweenCodePoints(1, 255),
  Schema.isPattern(/^[^\uD800-\uDFFF]*$/u)
)
export type IdempotencyKey = typeof IdempotencyKey.Type

/**
 * A step's id, unique in its workflow. The engine names each time a step runs
 * after it, as `<id>#<iteration>`.
 */
export const WorkflowStepId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_-]{0,49}$/, {
    message:
      "Expected a lower-case letter, then at most 49 lower-case letters, digits, hyphens or underscores"
  })
)

export const WorkflowStepOrigin = Schema.Struct({
  runId: WorkflowRunId,
  stepId: WorkflowStepId,
  iteration: Schema.Natural
})
export type WorkflowStepOrigin = typeof WorkflowStepOrigin.Type
