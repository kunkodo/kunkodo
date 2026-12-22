import {
  SessionId,
  WorkflowBranchResult,
  type WorkflowRunContext,
  type WorkflowStepInput,
  type WorkflowStepOrigin,
  type WorkflowStepResult,
  WorkflowAgentResult,
  WorkflowWriteResult
} from "@kunkodo/protocol"
import { Context, Effect, Layer, Schema } from "effect"
import { Activity, DurableDeferred } from "effect/workflow"

export type AgentStep = Extract<WorkflowStepInput, { type: "agent" }>
export type WriteStep = Extract<WorkflowStepInput, { type: "write" }>
export type BranchStep = Extract<WorkflowStepInput, { type: "branch" }>

export class WorkflowStepError extends Schema.TaggedError<
  WorkflowStepError,
  { readonly brand: unique symbol }
>()("WorkflowStepError", { reason: Schema.String }) {}

export const activityName = (stepId: string, iteration: number) => `${stepId}#${iteration}`
const nameOf = ({ stepId, iteration }: WorkflowStepOrigin) => activityName(stepId, iteration)
const turnEnded = (origin: WorkflowStepOrigin) =>
  DurableDeferred.make(`${nameOf(origin)}/turn-ended`, { success: WorkflowAgentResult })

export const completeAgentStep = Effect.fn("completeAgentStep")(function* (
  origin: WorkflowStepOrigin,
  token: DurableDeferred.Token,
  result: WorkflowAgentResult
) {
  yield* DurableDeferred.succeed(turnEnded(origin), { token, value: result })
})
export const AgentStepToken = DurableDeferred.Token

export class AgentSteps extends Context.Service<
  AgentSteps,
  {
    readonly start: (
      run: WorkflowRunContext,
      origin: WorkflowStepOrigin,
      step: AgentStep,
      previousSession: SessionId | undefined,
      token: typeof AgentStepToken.Type
    ) => Effect.Effect<SessionId, WorkflowStepError>
  }
>()("kunkodo/workflow/AgentSteps") {}

export class OutsideWrites extends Context.Service<
  OutsideWrites,
  {
    readonly write: (
      run: WorkflowRunContext,
      origin: WorkflowStepOrigin,
      step: WriteStep,
      comment: string | undefined
    ) => Effect.Effect<WorkflowWriteResult, WorkflowStepError>
  }
>()("kunkodo/workflow/OutsideWrites") {
  static readonly layerUnavailable = Layer.succeed(this, {
    write: () =>
      Effect.succeed({
        outcome: "failed",
        reason: "Workflow writes to outside services are unavailable on this Agent Manager."
      })
  })
}

export class RunProjection extends Context.Service<
  RunProjection,
  {
    readonly startStep: (
      origin: WorkflowStepOrigin,
      type: WorkflowStepInput["type"]
    ) => Effect.Effect<void, WorkflowStepError>
    readonly endStep: (
      origin: WorkflowStepOrigin,
      result: WorkflowStepResult
    ) => Effect.Effect<void, WorkflowStepError>
    readonly endRun: (
      run: WorkflowRunContext,
      reason: string | null
    ) => Effect.Effect<void, WorkflowStepError>
  }
>()("kunkodo/workflow/RunProjection") {}

export const agentStep = Effect.fn("agentStep")(function* (
  run: WorkflowRunContext,
  origin: WorkflowStepOrigin,
  step: AgentStep,
  previousSession?: SessionId
) {
  const agents = yield* AgentSteps
  const projection = yield* RunProjection
  const ended = turnEnded(origin)
  const token = yield* DurableDeferred.token(ended)
  const sessionId = yield* Activity.make({
    name: nameOf(origin),
    success: SessionId,
    error: WorkflowStepError,
    execute: Effect.gen(function* () {
      yield* projection.startStep(origin, step.type)
      return yield* agents.start(run, origin, step, previousSession, token)
    })
  })
  const result = yield* DurableDeferred.await(ended)
  yield* projection.endStep(origin, result)
  return { sessionId, result }
})

export const writeStep = Effect.fn("writeStep")(function* (
  run: WorkflowRunContext,
  origin: WorkflowStepOrigin,
  step: WriteStep,
  comment?: string
) {
  const writes = yield* OutsideWrites
  const projection = yield* RunProjection
  const result = yield* Activity.make({
    name: nameOf(origin),
    success: WorkflowWriteResult,
    error: WorkflowStepError,
    execute: Effect.gen(function* () {
      yield* projection.startStep(origin, step.type)
      return yield* writes.write(run, origin, step, comment)
    })
  })
  yield* projection.endStep(origin, result)
  return result
})

export const branchStep = Effect.fn("branchStep")(function* (
  origin: WorkflowStepOrigin,
  step: BranchStep,
  result: WorkflowAgentResult | WorkflowWriteResult | undefined,
  taken: number
) {
  const projection = yield* RunProjection
  const value =
    result === undefined
      ? undefined
      : "ended" in result
        ? step.when.field === "ended"
          ? result.ended
          : result.lastMessage
        : result.outcome
  const answer = yield* Activity.make({
    name: nameOf(origin),
    success: WorkflowBranchResult,
    error: WorkflowStepError,
    execute: Effect.gen(function* () {
      yield* projection.startStep(origin, step.type)
      const goto = value === step.when.equals ? step.goto : null
      if (goto !== null && step.cap !== undefined && taken >= step.cap)
        return yield* new WorkflowStepError({
          reason: `Branch "${step.id}" reached its cap of ${step.cap}.`
        })
      return { goto } satisfies WorkflowBranchResult
    })
  })
  yield* projection.endStep(origin, answer)
  return answer
})
