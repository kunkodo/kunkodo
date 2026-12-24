import { Schema } from "effect"
import { ChangeCursor } from "./Change.ts"
import { ChangeLogId, EnablementId, MemberId, SessionId, WorkflowId, WorkstreamId } from "./Ids.ts"
import { SubscriptionTarget } from "./Subscription.ts"
import { TranscriptUpdate } from "./Transcript.ts"
import { Workflow, WorkflowVersion } from "./Workflow.ts"
import { Attachment, Entry, WorkflowVersionNumber, Workstream } from "./Workstream.ts"

export const TransferHeader = Schema.Struct({
  workstream: Workstream,
  sourceMemberId: Schema.optionalKey(MemberId),
  changeLogId: ChangeLogId,
  headCursor: Schema.Natural,
  transcriptRevision: Schema.Natural,
  pinRevision: Schema.Natural
})

export const WorkflowForTransfer = Schema.Struct({ workflow: Workflow, version: WorkflowVersion })

export const TransferRecord = Schema.Union([
  Schema.Struct({ type: Schema.Literal("entry"), entry: Entry }),
  Schema.Struct({
    type: Schema.Literal("attachment"),
    attachment: Attachment,
    events: Schema.Natural
  }),
  Schema.Struct({
    type: Schema.Literal("follow"),
    sessionId: SessionId,
    target: SubscriptionTarget
  }),
  Schema.Struct({
    type: Schema.Literal("transcript"),
    sessionId: SessionId,
    update: TranscriptUpdate
  }),
  Schema.Struct({
    type: Schema.Literal("workflow"),
    ...WorkflowForTransfer.fields,
    enablements: Schema.Natural
  })
])
export type TransferRecord = typeof TransferRecord.Type

export const TransferPosition = Schema.Struct({
  section: Schema.Literals(["entry", "attachment", "follow", "transcript", "workflow"]),
  key: Schema.String.check(Schema.isMaxLength(100)),
  cursor: Schema.Natural
})

export const TransferPage = Schema.Struct({
  header: TransferHeader,
  records: Schema.Array(TransferRecord).check(Schema.isMaxLength(16)),
  next: Schema.optionalKey(TransferPosition)
})

export const ExportWorkstreamInput = Schema.Struct({
  workstreamId: WorkstreamId,
  after: Schema.optionalKey(TransferPosition),
  snapshot: Schema.optionalKey(
    Schema.Struct({
      changeLogId: ChangeLogId,
      headCursor: Schema.Natural,
      transcriptRevision: Schema.Natural,
      pinRevision: Schema.Natural
    })
  )
})

export const WorkstreamTransferId = Schema.String.check(Schema.isUUID(4))

export const ImportWorkstreamPageInput = Schema.Struct({
  transferId: WorkstreamTransferId,
  index: Schema.Natural,
  complete: Schema.Boolean,
  header: TransferHeader,
  records: TransferPage.fields.records
})

export const FinishWorkstreamImportInput = Schema.Struct({
  transferId: WorkstreamTransferId,
  pages: Schema.Int.check(Schema.isGreaterThan(0))
})

export const WorkstreamImportReceipt = Schema.Struct({
  workstreamId: WorkstreamId,
  cursor: ChangeCursor
})
export type WorkstreamImportReceipt = typeof WorkstreamImportReceipt.Type

export const WorkflowExportPin = Schema.Struct({
  enablementId: EnablementId,
  workflowId: WorkflowId,
  workstreamId: WorkstreamId,
  version: WorkflowVersionNumber,
  operation: Schema.Natural,
  active: Schema.Boolean
})

export class WorkstreamTransferRefused extends Schema.TaggedError<
  WorkstreamTransferRefused,
  { readonly brand: unique symbol }
>()("WorkstreamTransferRefused", {
  reason: Schema.Literals([
    "source_changed",
    "workstream_exists",
    "workflow_name_taken",
    "workflow_version_conflict",
    "record_conflict",
    "session_attached",
    "session_not_on_machine",
    "invalid_page",
    "incomplete_transfer"
  ]),
  workflowName: Schema.optionalKey(Schema.String),
  /** With `session_attached`: the title of the workstream that has the session. */
  attachedTo: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    switch (this.reason) {
      case "source_changed":
        return "The source workstream changed during export. Start the import again."
      case "workstream_exists":
        return "This Coordinator already has that workstream."
      case "workflow_name_taken":
        return `The library already has a different workflow named “${this.workflowName}”.`
      case "workflow_version_conflict":
        return `The library has different content for that version of “${this.workflowName}”.`
      case "record_conflict":
        return "A record in the workstream conflicts with one on this Coordinator."
      case "session_attached":
        return `A session of the workstream is in another one on this Coordinator, “${this.attachedTo}”.`
      case "session_not_on_machine":
        return "A session of the workstream belongs to another machine on this Coordinator."
      case "invalid_page":
        return "The export contains an invalid page."
      case "incomplete_transfer":
        return "The Coordinator has only part of this import."
    }
  }
}
