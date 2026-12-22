import {
  type SessionId,
  type WorkflowAgentResult,
  WorkflowDefinitionInput,
  WorkflowRunContext,
  type WorkflowWriteResult
} from "@kunkodo/protocol"
import { Cause, Effect, Option } from "effect"
import { Workflow } from "effect/workflow"
import { agentStep, branchStep, RunProjection, WorkflowStepError, writeStep } from "./Steps.ts"

export const DataWorkflow = Workflow.make("DataWorkflow@1", {
  payload: {
    run: WorkflowRunContext,
    definition: WorkflowDefinitionInput
  },
  error: WorkflowStepError,
  idempotencyKey: ({ run }) => run.runId
})

const interpret = Effect.fn("DataWorkflow.interpret")(function* (
  run: WorkflowRunContext,
  { steps }: WorkflowDefinitionInput
) {
  const iterations = new Map<string, number>()
  const branches = new Map<string, number>()
  const results = new Map<string, WorkflowAgentResult | WorkflowWriteResult>()
  let session: SessionId | undefined
  for (let index = 0; index < steps.length;) {
    const step = steps[index]!
    const iteration = iterations.get(step.id) ?? 0
    const origin = { runId: run.runId, stepId: step.id, iteration }
    iterations.set(step.id, iteration + 1)
    index++
    switch (step.type) {
      case "agent": {
        const { sessionId, result } = yield* agentStep(run, origin, step, session)
        session = sessionId
        results.set(step.id, result)
        break
      }
      case "write": {
        const action = step.action
        const source =
          action.type === "comment" && action.fromStep !== undefined
            ? results.get(action.fromStep)
            : undefined
        const comment =
          source !== undefined && "lastMessage" in source
            ? source.lastMessage
            : action.type === "comment"
              ? action.text
              : undefined
        results.set(step.id, yield* writeStep(run, origin, step, comment))
        break
      }
      case "branch": {
        const taken = branches.get(step.id) ?? 0
        const target = yield* branchStep(origin, step, results.get(step.when.step), taken)
        if (target.goto !== null) {
          if (typeof target.goto !== "string") return
          branches.set(step.id, taken + 1)
          index = steps.findIndex(({ id }) => id === target.goto)
        }
        break
      }
    }
  }
})

export const DataWorkflowLayer = DataWorkflow.toLayer(
  Effect.fn("DataWorkflow")(function* ({ run, definition }) {
    const projection = yield* RunProjection
    yield* interpret(run, definition).pipe(
      Effect.tapCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void
        const error = Cause.findErrorOption(cause)
        return projection.endRun(
          run,
          Option.isSome(error) ? error.value.reason : "The workflow failed unexpectedly."
        )
      })
    )
    yield* projection.endRun(run, null)
  })
)
