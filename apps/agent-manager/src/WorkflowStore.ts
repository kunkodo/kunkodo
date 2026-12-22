import {
  WorkflowRunUpdate,
  WorkflowRunChange,
  WorkflowRun,
  WorkflowStepRun,
  WorkflowStepOrigin,
  WorkflowDefinitionInput,
  WorkflowRunContext,
  WorkflowRunId,
  SessionId,
  UserMessageId,
  StoreError,
  WorkflowRequestError
} from "@kunkodo/protocol"
import { AgentStepToken, RunProjection, WorkflowStepError } from "@kunkodo/workflow"
import { Clock, Context, Effect, Latch, Layer, Option, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

const RunJson = Schema.fromJsonString(WorkflowRun)
const StepJson = Schema.fromJsonString(WorkflowStepRun)
const DefinitionJson = Schema.fromJsonString(WorkflowDefinitionInput)
const ChangeJson = Schema.fromJsonString(WorkflowRunChange)
const RunRow = Schema.Struct({
  id: WorkflowRunId,
  value: RunJson,
  definition: DefinitionJson,
  submitted: Schema.Literals([0, 1]),
  cancelling: Schema.Literals([0, 1])
})
export const WorkflowWait = Schema.Struct({
  origin: WorkflowStepOrigin,
  sessionId: SessionId,
  messageId: UserMessageId,
  token: AgentStepToken
})
export type WorkflowWait = typeof WorkflowWait.Type
const WaitJson = Schema.fromJsonString(WorkflowWait)
const StepRow = Schema.Struct({ value: StepJson, wait: Schema.NullOr(WaitJson) })
const settling = "This workflow run has ended or is being cancelled."

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const readRun = SqlSchema.findOneOption({
    Request: WorkflowRunId,
    Result: RunRow,
    execute: (id) => sql`SELECT * FROM workflow_runs WHERE id = ${id}`
  })
  const readSteps = SqlSchema.findAll({
    Request: Schema.Struct({ runId: WorkflowRunId, afterCursor: Schema.Natural }),
    Result: Schema.Struct({ cursor: Schema.Natural, value: StepJson }),
    execute: ({ runId, afterCursor }) => sql`
      SELECT rowid AS cursor, value FROM workflow_steps
      WHERE run_id = ${runId} AND rowid > ${afterCursor} ORDER BY rowid LIMIT 100
    `
  })
  const readStep = SqlSchema.findOneOption({
    Request: WorkflowStepOrigin,
    Result: StepRow,
    execute: ({ runId, stepId, iteration }) =>
      sql`SELECT value, wait FROM workflow_steps
        WHERE run_id = ${runId} AND step_id = ${stepId} AND iteration = ${iteration}`
  })
  const pending = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RunRow,
    execute: () => sql`SELECT * FROM workflow_runs
      WHERE cancelling = 1 OR (submitted = 0 AND json_extract(value, '$.endedAt') IS NULL)`
  })
  const waiting = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ wait: WaitJson }),
    execute: () => sql`SELECT wait FROM workflow_steps WHERE wait IS NOT NULL`
  })
  const page = SqlSchema.findAll({
    Request: Schema.Natural,
    Result: Schema.Struct({ ...WorkflowRunUpdate.fields, change: ChangeJson }),
    execute: (after) => sql`SELECT cursor, change FROM workflow_run_updates
      WHERE cursor > ${after} ORDER BY cursor LIMIT 100`
  })
  const list = SqlSchema.findAll({
    Request: Schema.Natural,
    Result: Schema.Struct({ cursor: Schema.Natural, value: RunJson }),
    execute: (after) => sql`SELECT rowid AS cursor, value FROM workflow_runs
      WHERE rowid > ${after} ORDER BY rowid LIMIT 100`
  })
  const subscribers = new Set<Latch.Latch>()
  const wake = Effect.suspend(() =>
    Effect.forEach(subscribers, (latch) => latch.open, { discard: true })
  )
  const publish = SqlSchema.void({
    Request: ChangeJson,
    execute: (change) => sql`INSERT INTO workflow_run_updates (change) VALUES (${change})`
  })

  const saveRun = Effect.fn("WorkflowStore.saveRun")(function* (run: WorkflowRun) {
    const value = yield* Schema.encodeEffect(RunJson)(run)
    yield* sql`UPDATE workflow_runs SET value = ${value} WHERE id = ${run.runId}`
    yield* publish({ type: "run", run })
  })
  const saveStep = Effect.fn("WorkflowStore.saveStep")(function* (
    step: WorkflowStepRun,
    wait: WorkflowWait | null = null
  ) {
    const value = yield* Schema.encodeEffect(StepJson)(step)
    const encoded = wait === null ? null : yield* Schema.encodeEffect(WaitJson)(wait)
    yield* sql`INSERT INTO workflow_steps (run_id, step_id, iteration, value, wait)
      VALUES (${step.runId}, ${step.stepId}, ${step.iteration}, ${value}, ${encoded})
      ON CONFLICT (run_id, step_id, iteration) DO UPDATE SET value = excluded.value, wait = excluded.wait`
    yield* publish({ type: "step", step })
  })
  const byId = Effect.fn("WorkflowStore.byId")(
    function* (id: WorkflowRunId) {
      const found = yield* readRun(id)
      if (Option.isNone(found))
        return yield* new WorkflowRequestError({ message: "That workflow run could not be found." })
      return found.value
    },
    Effect.catchTags(storeFailures("WorkflowStore.byId"))
  )

  const reserve = Effect.fn("WorkflowStore.reserve")(
    function* (context: WorkflowRunContext, definition: WorkflowDefinitionInput) {
      const prior = yield* readRun(context.runId)
      if (Option.isSome(prior)) return prior.value
      const run: WorkflowRun = {
        ...context,
        state: "starting",
        currentStep: null,
        endedAt: null,
        createdAt: yield* Clock.currentTimeMillis,
        reason: null
      }
      const value = yield* Schema.encodeEffect(RunJson)(run)
      const pinned = yield* Schema.encodeEffect(DefinitionJson)(definition)
      yield* sql`INSERT INTO workflow_runs (id, value, definition) VALUES (${run.runId}, ${value}, ${pinned})`
      yield* publish({ type: "run", run })
      return {
        id: run.runId,
        value: run,
        definition,
        submitted: 0,
        cancelling: 0
      } satisfies typeof RunRow.Type
    },
    sql.withTransaction,
    Effect.tap(() => wake),
    Effect.catchTags(storeFailures("WorkflowStore.reserve"))
  )

  const writable = Effect.fn("WorkflowStore.writable")(function* (runId: WorkflowRunId) {
    const row = yield* byId(runId)
    if (row.cancelling || row.value.endedAt !== null)
      return yield* new WorkflowStepError({ reason: settling })
    return row.value
  })

  const project = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      sql.withTransaction,
      Effect.tap(() => wake),
      Effect.mapError((error) =>
        error instanceof WorkflowStepError
          ? error
          : new WorkflowStepError({ reason: "The workflow's progress could not be saved." })
      )
    )

  const startStep: RunProjection["Service"]["startStep"] = Effect.fn("WorkflowStore.startStep")(
    function* (origin, type) {
      const run = yield* writable(origin.runId)
      if (Option.isSome(yield* readStep(origin))) return
      yield* saveRun({ ...run, state: "running", currentStep: origin })
      yield* saveStep({
        ...origin,
        type,
        state: "running",
        sessionId: null,
        startedAt: yield* Clock.currentTimeMillis,
        endedAt: null,
        result: null
      })
    },
    project
  )

  const recordWait = Effect.fn("WorkflowStore.recordWait")(function* (wait: WorkflowWait) {
    const row = yield* readStep(wait.origin)
    if (Option.isNone(row))
      return yield* new WorkflowStepError({ reason: "The waiting agent step could not be found." })
    if (row.value.wait !== null) return
    yield* saveStep({ ...row.value.value, sessionId: wait.sessionId }, wait)
  }, project)

  const endStep: RunProjection["Service"]["endStep"] = Effect.fn("WorkflowStore.endStep")(
    function* (origin, result) {
      const row = yield* readStep(origin)
      if (Option.isNone(row) || row.value.value.endedAt !== null) return
      const run = yield* byId(origin.runId)
      const state =
        run.cancelling || ("ended" in result && result.ended === "cancelled")
          ? "cancelled"
          : ("ended" in result && result.ended === "failed") ||
              ("outcome" in result && result.outcome === "failed")
            ? "failed"
            : "completed"
      yield* saveStep({
        ...row.value.value,
        state,
        result,
        endedAt: yield* Clock.currentTimeMillis
      })
    },
    project
  )

  const endRun = Effect.fn("WorkflowStore.endRun")(function* (
    { runId }: WorkflowRunContext,
    reason: string | null
  ) {
    const { cancelling, value } = yield* byId(runId)
    if (value.endedAt !== null || cancelling) return
    const endedAt = yield* Clock.currentTimeMillis
    if (value.currentStep !== null) {
      const step = yield* readStep(value.currentStep)
      if (Option.isSome(step) && step.value.value.endedAt === null)
        yield* saveStep({ ...step.value.value, state: "failed", endedAt })
    }
    yield* saveRun({
      ...value,
      state: reason === null ? "completed" : "failed",
      endedAt,
      reason,
      currentStep: null
    })
  }, project)

  const requestCancel = Effect.fn("WorkflowStore.requestCancel")(
    function* (runId: WorkflowRunId) {
      const { value } = yield* byId(runId)
      if (value.endedAt === null)
        yield* sql`UPDATE workflow_runs SET cancelling = 1 WHERE id = ${runId}`
    },
    sql.withTransaction,
    Effect.catchTag("SqlError", storeFailures("WorkflowStore.requestCancel").SqlError)
  )

  const finishCancel = Effect.fn("WorkflowStore.finishCancel")(
    function* (runId: WorkflowRunId) {
      const { value } = yield* byId(runId)
      if (value.endedAt === null) {
        const endedAt = yield* Clock.currentTimeMillis
        if (value.currentStep !== null) {
          const step = yield* readStep(value.currentStep)
          if (Option.isSome(step) && step.value.value.endedAt === null)
            yield* saveStep({ ...step.value.value, state: "cancelled", endedAt })
        }
        yield* saveRun({ ...value, currentStep: null, state: "cancelled", endedAt })
      }
      yield* sql`UPDATE workflow_runs SET cancelling = 0 WHERE id = ${runId}`
    },
    sql.withTransaction,
    Effect.tap(() => wake),
    Effect.catchTags(storeFailures("WorkflowStore.finishCancel"))
  )

  const submitted = Effect.fn("WorkflowStore.submitted")(
    function* (runId: WorkflowRunId) {
      yield* sql`UPDATE workflow_runs SET submitted = 1 WHERE id = ${runId}`
    },
    Effect.catchTag("SqlError", storeFailures("WorkflowStore.submitted").SqlError)
  )

  const read = Effect.fn("WorkflowStore.read")(
    function* (runId: WorkflowRunId, afterCursor = 0) {
      const row = yield* byId(runId)
      const steps = yield* readSteps({ runId, afterCursor })
      return {
        run: row.value,
        steps: steps.map(({ value }) => value),
        cursor: steps.at(-1)?.cursor ?? afterCursor
      }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowStore.read"))
  )

  const updates = (after: number): Stream.Stream<WorkflowRunUpdate, StoreError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const latch = yield* Effect.acquireRelease(
          Effect.tap(Latch.make(), (news) => Effect.sync(() => subscribers.add(news))),
          (news) => Effect.sync(() => subscribers.delete(news))
        )
        return Stream.paginate(
          after,
          Effect.fn("WorkflowStore.updates")(
            function* (cursor) {
              while (true) {
                yield* latch.close
                const rows = yield* page(cursor)
                const last = rows.at(-1)
                if (last !== undefined) return [rows, Option.some(last.cursor)] as const
                yield* latch.await
              }
            },
            Effect.catchTags(storeFailures("WorkflowStore.updates"))
          )
        )
      })
    )
  return {
    reserve,
    read,
    readRun: (id: WorkflowRunId) =>
      readRun(id).pipe(Effect.catchTags(storeFailures("WorkflowStore.readRun"))),
    readStep: (origin: WorkflowStepOrigin) =>
      readStep(origin).pipe(Effect.catchTags(storeFailures("WorkflowStore.readStep"))),
    byId,
    writable,
    recordWait,
    submitted,
    requestCancel,
    finishCancel,
    updates,
    pending: pending().pipe(Effect.catchTags(storeFailures("WorkflowStore.pending"))),
    waiting: waiting().pipe(Effect.catchTags(storeFailures("WorkflowStore.waiting"))),
    list: (cursor: number) =>
      list(cursor).pipe(Effect.catchTags(storeFailures("WorkflowStore.list"))),
    wake,
    projection: RunProjection.of({ startStep, endStep, endRun })
  }
})

export class WorkflowStore extends Context.Service<WorkflowStore, Effect.Success<typeof make>>()(
  "kunkodo/agent-manager/WorkflowStore"
) {
  static readonly layer = Layer.effect(this, make)
  static readonly projection = Layer.effect(
    RunProjection,
    Effect.map(this, ({ projection }) => projection)
  )
}
