import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { DataWorkflow, DataWorkflowLayer, WorkflowEngine } from "../src/index.ts"

// The real engine on a real (in-memory) SQLite database. `it.live`, not
// `it.effect`: the engine polls its storage on the clock, which a
// TestClock would freeze.
const TestLive = DataWorkflowLayer.pipe(
  Layer.provideMerge(WorkflowEngine.layer),
  Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
)

describe("workflow engine", () => {
  it.live(
    "runs the data-workflow interpreter to completion",
    () =>
      Effect.gen(function* () {
        const results = yield* DataWorkflow.execute({
          runId: "run-1",
          definition: {
            name: "example",
            version: 1,
            steps: [
              { id: "first", kind: "Noop" },
              { id: "second", kind: "Noop" }
            ]
          },
          inputs: {}
        })
        assert.deepStrictEqual(results, [{ activity: "first#0" }, { activity: "second#0" }])
      }).pipe(Effect.provide(TestLive)),
    { timeout: 20_000 }
  )
})
