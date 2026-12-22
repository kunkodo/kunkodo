import { Schema, SchemaGetter } from "effect"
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
  WorkflowStepOrigin,
  WorkstreamId
} from "./Ids.ts"
import { WorkflowBranchTarget } from "./WorkflowDefinition.ts"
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
  goto: Schema.NullOr(WorkflowBranchTarget)
})
export type WorkflowBranchResult = typeof WorkflowBranchResult.Type

export const WorkflowStepResult = Schema.Union([
  WorkflowAgentResult,
  WorkflowWriteResult,
  WorkflowBranchResult
])
export type WorkflowStepResult = typeof WorkflowStepResult.Type

const runStates = ["starting", "running", "cancelling", "completed", "cancelled", "failed"] as const
const stepKinds = ["agent", "write", "branch"] as const
const stepStates = ["running", "completed", "cancelled", "failed"] as const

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
  trigger: Schema.Union([
    WorkflowTriggerInput,
    unknownType(["event", "decisions_written", "manual"])
  ])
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

export const WorkflowRunChange = Schema.Union([
  Schema.Struct({ type: Schema.Literal("run"), run: WorkflowRun }),
  Schema.Struct({ type: Schema.Literal("step"), step: WorkflowStepRun }),
  Schema.Struct({ type: Schema.Literal("run_status"), status: WorkflowRunStatus }),
  Schema.Struct({ type: Schema.Literal("reset") }),
  unknownType(["run", "step", "run_status", "reset"])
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
