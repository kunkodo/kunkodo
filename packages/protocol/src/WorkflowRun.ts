import { Schema } from "effect"
import { openEnum, unknownType } from "./Extensible.ts"
import { AgentEvent } from "./AgentEvent.ts"
import {
  EnablementId,
  EntryId,
  IdempotencyKey,
  ProjectId,
  SessionId,
  WorkflowId,
  WorkflowRunId,
  WorkflowStepId,
  WorkflowStepOrigin,
  WorkstreamId
} from "./Ids.ts"
import { WorkflowName, WorkflowVersionNumber } from "./Workstream.ts"

export const WorkflowTriggerInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("event"), event: AgentEvent }),
  Schema.Struct({
    type: Schema.Literal("decisions_written"),
    sessionId: SessionId,
    turn: Schema.Natural,
    decisions: Schema.Array(EntryId)
  }),
  Schema.Struct({ type: Schema.Literal("manual") })
])
export type WorkflowTriggerInput = typeof WorkflowTriggerInput.Type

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
  goto: Schema.NullOr(WorkflowStepId)
})
export type WorkflowBranchResult = typeof WorkflowBranchResult.Type

export const WorkflowStepResult = Schema.Union([
  WorkflowAgentResult,
  WorkflowWriteResult,
  WorkflowBranchResult
])
export type WorkflowStepResult = typeof WorkflowStepResult.Type

export const WorkflowRun = Schema.Struct({
  ...WorkflowRunContext.fields,
  state: openEnum(["starting", "running", "completed", "cancelled", "failed"]),
  currentStep: Schema.NullOr(WorkflowStepOrigin),
  createdAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite),
  reason: Schema.NullOr(Schema.String)
})
export type WorkflowRun = typeof WorkflowRun.Type

export const WorkflowStepRun = Schema.Struct({
  ...WorkflowStepOrigin.fields,
  type: Schema.Literals(["agent", "write", "branch"]),
  state: openEnum(["running", "completed", "cancelled", "failed"]),
  sessionId: Schema.NullOr(SessionId),
  result: Schema.NullOr(WorkflowStepResult),
  startedAt: Schema.Finite,
  endedAt: Schema.NullOr(Schema.Finite)
})
export type WorkflowStepRun = typeof WorkflowStepRun.Type

export const WorkflowRunChange = Schema.Union([
  Schema.Struct({ type: Schema.Literal("run"), run: WorkflowRun }),
  Schema.Struct({ type: Schema.Literal("step"), step: WorkflowStepRun }),
  unknownType(["run", "step"])
])
export type WorkflowRunChange = typeof WorkflowRunChange.Type
export const WorkflowRunUpdate = Schema.Struct({
  cursor: Schema.Natural,
  change: WorkflowRunChange
})
export type WorkflowRunUpdate = typeof WorkflowRunUpdate.Type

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
  offeredVersion: Schema.optionalKey(WorkflowVersionNumber),
  declinedVersion: Schema.NullOr(WorkflowVersionNumber)
})
export type WorkflowEnablement = typeof WorkflowEnablement.Type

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
