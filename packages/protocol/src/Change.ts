import { Schema } from "effect"
import { unknownType } from "./Extensible.ts"
import { ForgeItemMetadata } from "./Forge.ts"
import { ChangeLogId, MemberId, SessionId, WorkstreamId } from "./Ids.ts"
import { Timestamp } from "./Session.ts"
import { Invitation, Machine, Member } from "./Team.ts"
import { EventRecord, Subscription } from "./Subscription.ts"
import { Workflow, WorkflowVersion } from "./Workflow.ts"
import { Attachment, Entry, Workstream } from "./Workstream.ts"

// The Coordinator's change log (workstream-coordinator-core 0010, 0012): every
// change to what it holds, each with the full state it describes.

const KnownChange = Schema.Union([
  // A workstream was created or edited: it as it is now.
  Schema.Struct({ type: Schema.Literal("workstream"), workstream: Workstream }),
  Schema.Struct({ type: Schema.Literal("entry"), entry: Entry }),
  // Attached, or moved from another workstream.
  Schema.Struct({
    type: Schema.Literal("session_attached"),
    attachment: Attachment,
    movedFrom: Schema.optionalKey(WorkstreamId)
  }),
  Schema.Struct({
    type: Schema.Literal("session_detached"),
    sessionId: SessionId,
    workstreamId: WorkstreamId
  }),
  // A subscription was made or ended: it as it is now (events-integrations
  // 0002).
  Schema.Struct({ type: Schema.Literal("subscription"), subscription: Subscription }),
  // An event was recorded, or its delivery changed: it as it is now (0003).
  Schema.Struct({ type: Schema.Literal("event"), record: EventRecord }),
  // The same of an event for an enabled workflow (workflows 0009). A type of
  // its own: a client from before workflows would refuse an `event` that is
  // no session's, and skips a type it does not know.
  Schema.Struct({ type: Schema.Literal("workflow_event"), record: EventRecord }),
  // A new version of a workflow, and the workflow as it is with that version
  // (workflows 0008).
  Schema.Struct({
    type: Schema.Literal("workflow_version"),
    workflow: Workflow,
    version: WorkflowVersion
  }),
  // A forge item was read anew: what the Coordinator now knows of it (0004).
  Schema.Struct({ type: Schema.Literal("forge_item"), metadata: ForgeItemMetadata }),
  Schema.Struct({
    type: Schema.Literal("member"),
    member: Member,
    actor: Schema.optionalKey(MemberId)
  }),
  Schema.Struct({
    type: Schema.Literal("machine"),
    machine: Machine,
    actor: Schema.optionalKey(MemberId)
  }),
  Schema.Struct({
    type: Schema.Literal("invitation"),
    invitation: Invitation,
    actor: Schema.optionalKey(MemberId)
  })
])

/**
 * One change to what the Coordinator holds. The log of them is the whole
 * record: a client that reads it from the start needs no other call to have
 * every workstream, entry, attachment, subscription, event, forge item's
 * metadata, workflow, member, machine and invitation. Open, as `SessionUpdate` is.
 */
export const Change = Schema.Union([
  KnownChange,
  unknownType(KnownChange.members.map((change) => change.fields.type.literal))
])
export type Change = typeof Change.Type

/** Cursors start at one and have no gaps, across the whole Coordinator. */
export const ChangeCursor = Schema.Int.check(Schema.isGreaterThan(0))

export const ChangeEnvelope = Schema.Struct({
  cursor: ChangeCursor,
  timestamp: Timestamp,
  change: Change
})
export type ChangeEnvelope = typeof ChangeEnvelope.Type

export const ChangeRange = Schema.Struct({
  afterCursor: Schema.optionalKey(Schema.Natural),
  limit: Schema.Int.check(Schema.isGreaterThan(0))
})
export type ChangeRange = typeof ChangeRange.Type

/**
 * `changeLogId` names the log that the page and its head are of, so that a
 * cursor kept from another is not used on it (team-coordinator 0004).
 * Coordinators before 0.9.0 leave it out.
 */
export const ChangePage = Schema.Struct({
  changeLogId: Schema.optionalKey(ChangeLogId),
  changes: Schema.Array(ChangeEnvelope),
  headCursor: Schema.Natural
})
export type ChangePage = typeof ChangePage.Type
