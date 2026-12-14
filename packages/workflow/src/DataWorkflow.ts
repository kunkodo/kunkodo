import { Effect, Schema } from "effect"
import { Activity, Workflow } from "effect/workflow"

// A skeleton of the generic interpreter for data-defined workflows
// (decision 0023). The step kinds are placeholders: real ones (agent
// tasks, gates, loops) replace `Noop` as the product needs them.

/** One step of a data-defined workflow. */
export const StepDefinition = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("Noop")
})
export type StepDefinition = typeof StepDefinition.Type

/**
 * A workflow definition, pinned for the whole of a run: the interpreter
 * receives it in its payload, so later edits never affect a run in flight.
 */
export const DataWorkflowDefinition = Schema.Struct({
  name: Schema.String,
  version: Schema.Int,
  steps: Schema.Array(StepDefinition)
})
export type DataWorkflowDefinition = typeof DataWorkflowDefinition.Type

/** What one step produced. */
export const StepResult = Schema.Struct({
  activity: Schema.String
})
export type StepResult = typeof StepResult.Type

/**
 * The name of the `Activity` for a step's `iteration`th run. Including the
 * iteration keeps loop iterations from colliding in the engine's journal.
 */
export const activityName = (stepId: string, iteration: number): string => `${stepId}#${iteration}`

/**
 * The interpreter, registered as `name@version` (0023). Its version only
 * changes when the interpreter's own replay behaviour changes; old
 * versions stay registered until their runs end.
 */
export const DataWorkflow = Workflow.make("DataWorkflow@1", {
  payload: {
    runId: Schema.String,
    definition: DataWorkflowDefinition,
    inputs: Schema.Record(Schema.String, Schema.Json)
  },
  success: Schema.Array(StepResult),
  idempotencyKey: ({ runId }) => runId
})

const runStep = (step: StepDefinition, iteration: number) => {
  const name = activityName(step.id, iteration)
  switch (step.kind) {
    case "Noop":
      return Activity.make({
        name,
        success: StepResult,
        execute: Effect.succeed({ activity: name })
      })
  }
}

/** Registers the interpreter with the `WorkflowEngine`. */
export const DataWorkflowLayer = DataWorkflow.toLayer(
  Effect.fn("DataWorkflow")(function* ({ definition }) {
    const results: Array<StepResult> = []
    for (const step of definition.steps) {
      results.push(yield* runStep(step, 0))
    }
    return results
  })
)
