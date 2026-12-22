import { Schema, SchemaGetter } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { WorkflowTrigger, WorkflowTriggerInput } from "./AgentEvent.ts"
import {
  EnablementId,
  EntryId,
  IdempotencyKey,
  ProjectId,
  SessionId,
  WorkflowId,
  WorkflowRunId,
  WorkflowStepOrigin,
  WorkstreamId
} from "./Ids.ts"
import { WorkflowBranchTarget } from "./WorkflowDefinition.ts"
import { WorkflowName, WorkflowVersionNumber } from "./Workstream.ts"

export const WorkflowRunContext = Schema.Struct({
  runId: WorkflowRunId,
  enablementId: EnablementId,
  workflowId: WorkflowId,
  workflowName: WorkflowName,
  version: WorkflowVersionNumber,
  projectId: ProjectId,
  workstreamId: WorkstreamId,
  trigger: WorkflowTriggerInput
})
export type WorkflowRunContext = typeof WorkflowRunContext.Type

export const WorkflowAgentResult = Schema.Struct({
  ended: Schema.Literals(["completed", "failed", "cancelled"]),
  decisions: Schema.Array(EntryId),
  lastMessage: Schema.String
})
export type WorkflowAgentResult = typeof WorkflowAgentResult.Type

export const WorkflowWriteResult = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("done") }),
  Schema.Struct({ outcome: Schema.Literal("failed"), reason: Schema.NonEmptyString })
])
export type WorkflowWriteResult = typeof WorkflowWriteResult.Type

export const WorkflowBranchResult = Schema.Struct({
  goto: Schema.NullOr(WorkflowBranchTarget)
})
export type WorkflowBranchResult = typeof WorkflowBranchResult.Type

export const WorkflowStepResult = Schema.Union([
  WorkflowAgentResult,
  WorkflowWriteResult,
  WorkflowBranchResult
])
export type WorkflowStepResult = typeof WorkflowStepResult.Type

const runStates = [
  "starting",
  "running",
  "confirming",
  "cancelling",
  "completed",
  "cancelled",
  "failed"
] as const
const stepKinds = ["agent", "write", "branch"] as const
const stepStates = ["running", "confirming", "completed", "cancelled", "failed"] as const

export const WorkflowRunWrite = Schema.Struct({
  ...WorkflowRunContext.fields,
  state: Schema.Literals(runStates),
  currentStep: Schema.NullOr(WorkflowStepOrigin),
  createdAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
  reason: Schema.NullOr(Schema.String)
})
export const WorkflowRun = WorkflowRunWrite.mapFields((fields) => ({
  ...fields,
  state: openEnum(runStates),
  trigger: WorkflowTrigger
}))
export type WorkflowRun = typeof WorkflowRun.Type
export type WorkflowRunWrite = typeof WorkflowRunWrite.Type

export const WorkflowStepRunWrite = Schema.Struct({
  ...WorkflowStepOrigin.fields,
  type: Schema.Literals(stepKinds),
  state: Schema.Literals(stepStates),
  sessionId: Schema.NullOr(SessionId),
  result: Schema.NullOr(WorkflowStepResult),
  startedAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite)
})
const OpaqueResult = Schema.JsonObject.pipe(
  Schema.decodeTo(Schema.Struct({ type: Schema.Literal("unknown"), raw: Schema.JsonObject }), {
    decode: SchemaGetter.transform((raw) => ({ type: "unknown" as const, raw })),
    encode: SchemaGetter.transform(({ raw }) => raw)
  })
)
export const WorkflowStepRun = WorkflowStepRunWrite.mapFields((fields) => ({
  ...fields,
  type: openEnum(stepKinds),
  state: openEnum(stepStates),
  result: Schema.NullOr(
    Schema.Union([
      WorkflowAgentResult.mapFields((resultFields) => ({
        ...resultFields,
        ended: openEnum(["completed", "failed", "cancelled"])
      })),
      WorkflowWriteResult,
      WorkflowBranchResult,
      OpaqueResult
    ])
  )
}))
export type WorkflowStepRunWrite = typeof WorkflowStepRunWrite.Type
export type WorkflowStepRun = typeof WorkflowStepRun.Type

const statusFields = {
  runId: WorkflowRunId,
  currentStep: WorkflowRunWrite.fields.currentStep,
  endedAt: WorkflowRunWrite.fields.endedAt,
  reason: WorkflowRunWrite.fields.reason
}
export const WorkflowRunStatusWrite = Schema.Struct({
  ...statusFields,
  state: WorkflowRunWrite.fields.state
})
export const WorkflowRunStatus = Schema.Struct({ ...statusFields, state: WorkflowRun.fields.state })

/**
 * A workflow the engineer enabled for a workstream. A newer version on offer is
 * not in it: a client compares `version` and `declinedVersion` with the
 * library's latest (workflows 0019).
 */
export const WorkflowEnablement = Schema.Struct({
  id: EnablementId,
  workflowId: WorkflowId,
  workflowName: WorkflowName,
  version: WorkflowVersionNumber,
  workstreamId: WorkstreamId,
  projectId: ProjectId,
  enabled: Schema.Boolean,
  syncing: Schema.Boolean,
  syncError: Schema.optionalKey(Schema.String),
  declinedVersion: Schema.NullOr(WorkflowVersionNumber)
})
export type WorkflowEnablement = typeof WorkflowEnablement.Type

export const WorkflowRunChange = Schema.Union([
  Schema.Struct({ type: Schema.Literal("run"), run: WorkflowRun }),
  Schema.Struct({ type: Schema.Literal("step"), step: WorkflowStepRun }),
  Schema.Struct({ type: Schema.Literal("run_status"), status: WorkflowRunStatus }),
  // The enablement as it is now: enabled, its version chosen, disabled, or its
  // subscription settled with the Coordinator.
  Schema.Struct({ type: Schema.Literal("enablement"), enablement: WorkflowEnablement }),
  // Sent once: the client has been sent everything as it was when the stream
  // began, up to this cursor, and what follows is live.
  Schema.Struct({ type: Schema.Literal("caught_up") }),
  // The feed cannot go on from the client's position. Read the pages of
  // `ListWorkflowRuns` and `ListWorkflowEnablements`, then follow from the first
  // page's position.
  Schema.Struct({ type: Schema.Literal("reset") }),
  unknownType(["run", "step", "run_status", "enablement", "caught_up", "reset"])
])
export type WorkflowRunChange = typeof WorkflowRunChange.Type
/**
 * One change to this Agent Manager's workflows: its runs, their steps and what is
 * enabled. Cursors have no gaps. `caught_up` and `reset` are no change, and
 * carry the cursor the feed is at.
 */
export const WorkflowRunUpdate = Schema.Struct({
  cursor: Schema.Natural,
  change: WorkflowRunChange
})
export type WorkflowRunUpdate = typeof WorkflowRunUpdate.Type

/**
 * A position in one Agent Manager's feed of workflow changes. The store id names
 * the database the cursor counts in: one from another, as after the data
 * directory was replaced, gets a `reset`.
 */
export const WorkflowFeedPosition = Schema.Struct({
  storeId: Schema.NonEmptyString,
  cursor: Schema.Natural
})
export type WorkflowFeedPosition = typeof WorkflowFeedPosition.Type

/** Where a page of runs ended: at a run, and the last step sent of it. */
export const WorkflowRunPageCursor = Schema.Struct({ run: Schema.Natural, step: Schema.Natural })
export type WorkflowRunPageCursor = typeof WorkflowRunPageCursor.Type

/**
 * Runs, newest first, each with its steps in the order they started. A page is
 * bounded, so a run with many steps goes on in the next one: the same run again,
 * with the steps that follow. `position` is where the feed was when the page was
 * read.
 */
export const WorkflowRunPage = Schema.Struct({
  runs: Schema.Array(Schema.Struct({ run: WorkflowRun, steps: Schema.Array(WorkflowStepRun) })),
  position: WorkflowFeedPosition,
  next: Schema.NullOr(WorkflowRunPageCursor)
})
export type WorkflowRunPage = typeof WorkflowRunPage.Type

export const WorkflowEnablementPage = Schema.Struct({
  enablements: Schema.Array(WorkflowEnablement),
  position: WorkflowFeedPosition,
  next: Schema.NullOr(Schema.Natural)
})
export type WorkflowEnablementPage = typeof WorkflowEnablementPage.Type

export class WorkflowRequestError extends Schema.TaggedError<
  WorkflowRequestError,
  { readonly brand: unique symbol }
>()("WorkflowRequestError", { message: Schema.String }) {}
export const EnableWorkflowInput = Schema.Struct({
  workflowId: WorkflowId,
  version: WorkflowVersionNumber,
  projectId: ProjectId,
  workstreamId: WorkstreamId,
  idempotencyKey: IdempotencyKey
})
export const ChooseWorkflowVersionInput = Schema.Struct({
  enablementId: EnablementId,
  expectedVersion: WorkflowVersionNumber,
  version: WorkflowVersionNumber,
  accept: Schema.Boolean
})
