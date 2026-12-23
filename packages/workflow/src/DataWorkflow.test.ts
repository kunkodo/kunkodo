import { SqliteClient } from "@effect/sql-sqlite-node"
import { assert, it } from "@effect/vitest"
import {
  EnablementId,
  ProjectId,
  SessionId,
  WorkflowId,
  WorkflowRunId,
  WorkstreamId,
  type WorkflowRunContext
} from "@kunkodo/protocol"
import { Effect, Layer, Ref } from "effect"
import { Workflow } from "effect/workflow"
import {
  agentStep,
  AgentSteps,
  branchStep,
  completeAgentStep,
  DataWorkflow,
  DataWorkflowLayer,
  OutsideWrites,
  RunProjection,
  WorkflowEngine,
  writeStep
} from "./index.ts"

const run: WorkflowRunContext = {
  runId: WorkflowRunId.make("manual:1"),
  enablementId: EnablementId.make("01a29e15-8a35-7399-a92d-bd877c493737"),
  workflowId: WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493737"),
  workflowName: "Example",
  projectId: ProjectId.make("01a29e15-8a35-7399-a92d-bd877c493737"),
  workstreamId: WorkstreamId.make("01a29e15-8a35-7399-a92d-bd877c493737"),
  version: 1,
  trigger: { type: "manual", key: "start" }
}
const session = SessionId.make("01a29e15-8a35-7399-a92d-bd877c493737")
const agent = {
  type: "agent",
  id: "agent",
  agent: "claude",
  mode: "default",
  prompt: "Go",
  session: "new"
} as const
const branch = {
  type: "branch",
  id: "branch",
  when: { step: "agent", field: "ended", equals: "completed" },
  goto: "agent",
  cap: 1
} as const
const finish = { type: "branch", id: branch.id, when: branch.when, goto: { type: "end" } } as const
const write = {
  type: "write",
  id: "write",
  target: { type: "address", url: "https://github.com/example/project/issues/1" },
  action: { type: "comment", fromStep: "agent" }
} as const
const origin = (stepId: string) => ({ runId: run.runId, stepId, iteration: 0 })
const result = { ended: "completed", decisions: [], lastMessage: "Done" } as const

const CodeWorkflow = Workflow.make("TestCodeWorkflow@1", {
  payload: {},
  idempotencyKey: () => run.runId
})
const CodeLayer = CodeWorkflow.toLayer(
  Effect.fn("TestCodeWorkflow")(function* () {
    const first = yield* agentStep(run, origin("agent"), agent)
    assert.strictEqual(first.sessionId, session)
    const posted = yield* writeStep(run, origin("write"), write, first.result.lastMessage)
    assert.deepStrictEqual(posted, { outcome: "done" })
    const target = yield* branchStep(origin("branch"), finish, first.result, 0)
    assert.deepStrictEqual(target, { goto: { type: "end" } })
    if (target.goto !== null && typeof target.goto !== "string") return
    yield* writeStep(run, origin("skipped"), write, first.result.lastMessage)
  }, Effect.orDie)
)
const dependencies = (started: Ref.Ref<string[]>) =>
  Layer.mergeAll(
    Layer.effect(
      AgentSteps,
      Effect.gen(function* () {
        const engine = yield* WorkflowEngine.Engine
        return AgentSteps.of({
          start: (_, stepOrigin, __, ___, token) =>
            completeAgentStep(stepOrigin, token, result).pipe(
              Effect.provideService(WorkflowEngine.Engine, engine),
              Effect.as(session)
            )
        })
      })
    ),
    Layer.succeed(OutsideWrites, {
      write: (_, __, ___, comment) =>
        Effect.sync(() => {
          assert.strictEqual(comment, "Done")
          return { outcome: "done" } as const
        })
    }),
    Layer.succeed(RunProjection, {
      startStep: ({ stepId, iteration }) =>
        Ref.update(started, (steps) => [...steps, `${stepId}#${iteration}`]),
      endStep: () => Effect.void,
      endRun: () => Effect.void
    })
  ).pipe(
    Layer.provideMerge(WorkflowEngine.layer),
    Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
  )

// Real SQLite and the cluster runner need the live clock for shard ownership.
it.live(
  "a workflow written in code uses the three step functions",
  () =>
    Effect.gen(function* () {
      const started = yield* Ref.make<string[]>([])
      yield* CodeWorkflow.execute({}).pipe(
        Effect.provide(CodeLayer.pipe(Layer.provideMerge(dependencies(started))))
      )
      assert.deepStrictEqual(yield* Ref.get(started), ["agent#0", "write#0", "branch#0"])
    }),
  { timeout: 20_000 }
)

it.live(
  "a data workflow fails when it would take the branch past its cap",
  () =>
    Effect.gen(function* () {
      const started = yield* Ref.make<string[]>([])
      const error = yield* DataWorkflow.execute({
        run,
        definition: { name: "Example", trigger: { type: "manual" }, steps: [agent, write, branch] }
      }).pipe(
        Effect.flip,
        Effect.provide(DataWorkflowLayer.pipe(Layer.provideMerge(dependencies(started))))
      )
      assert.strictEqual(error._tag, "WorkflowStepError")
      assert.deepStrictEqual(yield* Ref.get(started), [
        "agent#0",
        "write#0",
        "branch#0",
        "agent#1",
        "write#1",
        "branch#1"
      ])
    }),
  { timeout: 20_000 }
)

it.live(
  "completes a data run at an end target without executing its last step",
  () =>
    Effect.gen(function* () {
      const started = yield* Ref.make<string[]>([])
      yield* DataWorkflow.execute({
        run,
        definition: { name: "Example", trigger: { type: "manual" }, steps: [agent, finish, write] }
      }).pipe(Effect.provide(DataWorkflowLayer.pipe(Layer.provideMerge(dependencies(started)))))
      assert.deepStrictEqual(yield* Ref.get(started), ["agent#0", "branch#0"])
    }),
  { timeout: 20_000 }
)
