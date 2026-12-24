import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"
import {
  WorkflowEnablement,
  type WorkflowRunPage,
  WorkflowRunPageCursor,
  WorkflowRunUpdate,
  WorkflowRunChange,
  WorkflowRunWrite,
  WorkflowRunStatusWrite,
  WorkflowStepRunWrite,
  WorkflowStepOrigin,
  type WorkflowDefinitionInput,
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
import { PinnedDefinition } from "./PinnedDefinition.ts"
import { storeFailures } from "./StoreFailure.ts"

const RunJson = Schema.fromJsonString(WorkflowRunWrite)
const StepJson = Schema.fromJsonString(WorkflowStepRunWrite)
const ChangeJson = Schema.fromJsonString(WorkflowRunChange)
const ChangeWriteJson = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("run"), run: WorkflowRunWrite }),
    Schema.Struct({ type: Schema.Literal("step"), step: WorkflowStepRunWrite }),
    Schema.Struct({ type: Schema.Literal("run_status"), status: WorkflowRunStatusWrite }),
    Schema.Struct({ type: Schema.Literal("enablement"), enablement: WorkflowEnablement })
  ])
)
const RunRow = Schema.Struct({
  id: WorkflowRunId,
  value: RunJson,
  definition: PinnedDefinition,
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
// What clients are shown of a run is bounded: a feed page has 100 of them.
const maxShownText = 2048
const pageRows = 100
/**
 * The most characters of JSON in one page of runs, in UTF-16 units: well past a
 * run's or a step's own bound, so that every page holds at least one of each it
 * has.
 */
const maxRunPage = 1_000_000
/** What a page has around its runs: its position, whose store id has at most 100, and `next`. */
const pageFrame = 300
/** What it adds to its list, with the comma. */
const sizeIn = (value: unknown) => JSON.stringify(value).length + 1
const shorten = (value: unknown): unknown => {
  if (typeof value === "string")
    return (
      value.length > maxShownText ? `${value.slice(0, maxShownText - 1)}…` : value
    ).toWellFormed()
  if (Array.isArray(value)) return value.map(shorten)
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value).map(([key, field]) => [key, shorten(field)]))
    : value
}

/**
 * A run as clients are shown it: each text of what started it cut to 2,048
 * UTF-16 units (workflows 0011). The run itself keeps the whole of it, which
 * its agents are told.
 */
export const shownRun = (run: WorkflowRunWrite): WorkflowRunWrite => ({
  ...run,
  // Of the same shape: only texts in it are shorter.
  trigger: shorten(run.trigger) as WorkflowRunWrite["trigger"]
})

const settling = "This workflow run has ended or is being cancelled."

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const scope = yield* workflowCoordinatorScope
  const signals = yield* WorkflowSignals
  const readRun = SqlSchema.findOneOption({
    Request: WorkflowRunId,
    Result: RunRow,
    execute: (id) =>
      sql`SELECT * FROM workflow_runs WHERE id = ${id} AND coordinator_scope = ${scope}`
  })
  const readSteps = SqlSchema.findAll({
    Request: Schema.Struct({ runId: WorkflowRunId, afterCursor: Schema.Natural }),
    Result: Schema.Struct({ cursor: Schema.Natural, value: StepJson }),
    execute: ({ runId, afterCursor }) => sql`
      SELECT rowid AS cursor, value FROM workflow_steps
      WHERE run_id = ${runId} AND rowid > ${afterCursor} ORDER BY rowid LIMIT ${pageRows}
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
      WHERE coordinator_scope = ${scope}
        AND (cancelling = 1 OR (submitted = 0 AND json_extract(value, '$.endedAt') IS NULL))`
  })
  const waiting = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ wait: WaitJson }),
    execute: () => sql`SELECT s.wait FROM workflow_steps s JOIN workflow_runs r ON r.id = s.run_id
      WHERE s.wait IS NOT NULL AND r.coordinator_scope = ${scope}`
  })
  const page = SqlSchema.findAll({
    Request: Schema.Natural,
    Result: Schema.Struct({
      ...WorkflowRunUpdate.fields,
      change: ChangeJson,
      coordinator_scope: Schema.String
    }),
    execute: (after) => sql`SELECT cursor, change, coordinator_scope FROM workflow_run_updates
      WHERE cursor > ${after} ORDER BY cursor LIMIT ${pageRows}`
  })
  const feedRange = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ first: Schema.Natural, last: Schema.Natural }),
    execute: () => sql`SELECT COALESCE(MIN(cursor), 0) AS first,
      COALESCE(MAX(cursor), 0) AS last FROM workflow_run_updates`
  })
  const headCursor = feedRange().pipe(
    Effect.map(({ last }) => last),
    Effect.catchTag("NoSuchElementError", Effect.die)
  )
  const nextPage = (cursor: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const { first, last } = yield* feedRange()
          if (cursor < first - 1 || cursor > last) {
            return [{ cursor: last, change: { type: "reset" } }] satisfies WorkflowRunUpdate[]
          }
          const rows = yield* page(cursor)
          return rows.map(({ coordinator_scope: rowScope, ...row }): WorkflowRunUpdate =>
            rowScope !== scope
              ? {
                  cursor: row.cursor,
                  change: { type: "unknown", raw: { type: "other_coordinator" } }
                }
              : row
          )
        })
      )
      .pipe(Effect.catchTag("NoSuchElementError", Effect.die))
  const runPage = SqlSchema.findAll({
    Request: Schema.NullOr(WorkflowRunPageCursor),
    Result: Schema.Struct({ cursor: Schema.Natural, value: RunJson }),
    execute: (after) => sql`SELECT rowid AS cursor, value FROM workflow_runs
      WHERE coordinator_scope = ${scope}
        AND (${after?.run ?? null} IS NULL OR rowid <= ${after?.run ?? null})
      ORDER BY rowid DESC LIMIT ${pageRows}`
  })
  const subscribers = new Set<Latch.Latch>()
  const wake = Effect.suspend(() =>
    Effect.forEach(subscribers, (latch) => latch.open, { discard: true })
  )
  const publish = SqlSchema.void({
    Request: ChangeWriteJson,
    execute: (change) =>
      sql`INSERT INTO workflow_run_updates (change, coordinator_scope) VALUES (${change}, ${scope})`
  })

  const saveRun = Effect.fn("WorkflowStore.saveRun")(function* (run: WorkflowRunWrite) {
    const value = yield* Schema.encodeEffect(RunJson)(run)
    yield* sql`UPDATE workflow_runs SET value = ${value} WHERE id = ${run.runId}`
    const { runId, state, currentStep, endedAt, reason } = run
    yield* publish({ type: "run_status", status: { runId, state, currentStep, endedAt, reason } })
  })
  const saveStep = Effect.fn("WorkflowStore.saveStep")(function* (
    step: WorkflowStepRunWrite,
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
      const run: WorkflowRunWrite = {
        ...context,
        state: "starting",
        currentStep: null,
        endedAt: null,
        createdAt: yield* Clock.currentTimeMillis,
        reason: null
      }
      const value = yield* Schema.encodeEffect(RunJson)(run)
      const pinned = yield* Schema.encodeEffect(PinnedDefinition)(definition)
      yield* sql`INSERT INTO workflow_runs (id, value, definition, coordinator_scope)
        VALUES (${run.runId}, ${value}, ${pinned}, ${scope})`
      yield* publish({ type: "run", run: shownRun(run) })
      return {
        id: run.runId,
        value: run,
        definition,
        submitted: 0,
        cancelling: 0
      } satisfies typeof RunRow.Type
    },
    sql.withTransaction,
    Effect.tap(() => Effect.andThen(wake, signals.changed.open)),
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

  const setWriteState = Effect.fn("WorkflowStore.setWriteState")(function* (
    origin: WorkflowStepOrigin,
    state: "confirming" | "running"
  ) {
    const run = yield* writable(origin.runId)
    const row = yield* readStep(origin)
    if (Option.isNone(row) || row.value.value.endedAt !== null || row.value.value.state === state)
      return
    yield* saveRun({ ...run, state })
    yield* saveStep({ ...row.value.value, state })
  }, project)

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
      if (value.endedAt !== null || value.state === "cancelling") return
      yield* sql`UPDATE workflow_runs SET cancelling = 1 WHERE id = ${runId}`
      yield* saveRun({ ...value, state: "cancelling" })
    },
    sql.withTransaction,
    Effect.tap(() => Effect.andThen(wake, signals.changed.open)),
    Effect.catchTags(storeFailures("WorkflowStore.requestCancel"))
  )

  const finishCancel = Effect.fn("WorkflowStore.finishCancel")(
    function* (runId: WorkflowRunId, reason: string | undefined) {
      const { value } = yield* byId(runId)
      if (value.endedAt === null) {
        const endedAt = yield* Clock.currentTimeMillis
        if (value.currentStep !== null) {
          const step = yield* readStep(value.currentStep)
          if (Option.isSome(step) && step.value.value.endedAt === null)
            yield* saveStep({ ...step.value.value, state: "cancelled", endedAt })
        }
        yield* saveRun({
          ...value,
          currentStep: null,
          state: "cancelled",
          endedAt,
          reason: reason ?? value.reason
        })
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
        run: shownRun(row.value),
        steps: steps.map(({ value }) => value),
        cursor: steps.at(-1)?.cursor ?? afterCursor
      }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowStore.read"))
  )

  /** The runs before `after`, newest first, with their steps, as far as one page goes. */
  const list = Effect.fn("WorkflowStore.list")(
    function* (after: WorkflowRunPageCursor | null) {
      const cursor = yield* headCursor
      const rows = yield* runPage(after)
      const runs: Array<WorkflowRunPage["runs"][number]> = []
      let left = maxRunPage - pageFrame
      for (const row of rows) {
        const run = shownRun(row.value)
        let step = row.cursor === after?.run ? after.step : 0
        left -= sizeIn({ run, steps: [] })
        if (left < 0 && runs.length > 0) return { runs, cursor, next: { run: row.cursor, step } }
        const steps: Array<WorkflowStepRunWrite> = []
        runs.push({ run, steps })
        while (true) {
          const found = yield* readSteps({ runId: row.value.runId, afterCursor: step })
          for (const { cursor: at, value } of found) {
            left -= sizeIn(value)
            if (left < 0) return { runs, cursor, next: { run: row.cursor, step } }
            steps.push(value)
            step = at
          }
          if (found.length < pageRows) break
        }
      }
      const last = rows.length === pageRows ? rows.at(-1) : undefined
      return { runs, cursor, next: last === undefined ? null : { run: last.cursor - 1, step: 0 } }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowStore.list"))
  )

  /** A run as a client is answered: with the feed's cursor when it was read. */
  const answer = Effect.fn("WorkflowStore.answer")(
    function* (runId: WorkflowRunId) {
      const { value } = yield* byId(runId)
      return { run: shownRun(value), cursor: yield* headCursor }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkflowStore.answer"))
  )

  /** Every change after a cursor, or from the first one kept. `null` is a cursor of another store. */
  const updates = (after: number | null): Stream.Stream<WorkflowRunUpdate, StoreError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const latch = yield* Effect.acquireRelease(
          Effect.tap(Latch.make(), (news) => Effect.sync(() => subscribers.add(news))),
          (news) => Effect.sync(() => subscribers.delete(news))
        )
        // Catching up is reading as far as the feed is now, not as far as it has
        // got to meanwhile: with runs that go on, that could take for ever.
        const head = yield* headCursor.pipe(
          Effect.catchTags(storeFailures("WorkflowStore.updates"))
        )
        let caughtUp = false
        return Stream.paginate(
          // No cursor of this store's is ahead of its feed.
          after ?? Number.MAX_SAFE_INTEGER,
          Effect.fn("WorkflowStore.updates")(
            function* (cursor) {
              while (true) {
                yield* latch.close
                const rows: Array<WorkflowRunUpdate> = [...(yield* nextPage(cursor))]
                const last = rows.at(-1)?.cursor ?? cursor
                if (!caughtUp && last >= head) {
                  caughtUp = true
                  rows.push({ cursor: last, change: { type: "caught_up" } })
                }
                if (rows.length > 0) return [rows, Option.some(last)] as const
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
    list,
    answer,
    headCursor,
    /** In the transaction that changes it: `wake` the feed's readers with it. */
    publishEnablement: (enablement: WorkflowEnablement) =>
      publish({ type: "enablement", enablement }),
    wake,
    setWriteState,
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
