import { createHash } from "node:crypto"
import {
  type EnablementId,
  type EventEnvelope,
  type IdempotencyKey,
  type WorkflowDeliveryOutcome,
  WorkflowRunContext,
  type WorkflowTriggerInput,
  WorkflowRequestError,
  WorkflowRunId,
  StoreError
} from "@kunkodo/protocol"
import { DataWorkflow, DataWorkflowLayer, OutsideWrites, WorkflowEngine } from "@kunkodo/workflow"
import { Context, Effect, Layer, Option, Stream } from "effect"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { WorkflowAgentSteps } from "./WorkflowAgentSteps.ts"
import { WorkflowEnablements, type EnablementRow } from "./WorkflowEnablements.ts"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { WorkflowStore } from "./WorkflowStore.ts"

const retryDelay = "2 seconds"

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.Engine
  const store = yield* WorkflowStore
  const enablements = yield* WorkflowEnablements
  const agents = yield* WorkflowAgentSteps
  const coordinator = yield* CoordinatorConnection
  const origins = yield* WorkflowEventOrigin

  const submit = Effect.fn("WorkflowManager.submit")(function* (id: WorkflowRunId) {
    const row = yield* store.byId(id)
    if (row.submitted) return row.value
    const run = workflowRunContextFields(row.value)
    yield* DataWorkflow.execute(
      { run, definition: row.definition },
      { discard: true, detached: true }
    ).pipe(
      Effect.provideService(WorkflowEngine.Engine, engine),
      Effect.catchDefect(() =>
        Effect.fail(new StoreError({ message: "The workflow engine could not start this run." }))
      )
    )
    yield* store.submitted(id)
    return (yield* store.byId(id)).value
  })

  const reserve = (row: EnablementRow, runId: WorkflowRunId, trigger: WorkflowTriggerInput) => {
    const {
      workflowId,
      workstreamId,
      workflowName,
      projectId,
      version,
      id: enablementId
    } = row.value
    return store.reserve(
      {
        runId,
        workflowId,
        workstreamId,
        workflowName,
        projectId,
        version,
        enablementId,
        trigger
      },
      row.definition
    )
  }

  const manualStart = Effect.fn("WorkflowManager.manualStart")(function* (
    id: EnablementId,
    key: IdempotencyKey
  ) {
    const digest = createHash("sha256").update(key).digest("hex")
    const runId = WorkflowRunId.make(`manual:${id}:${digest}`)
    const row = yield* enablements.get(id)
    const prior = yield* store.readRun(runId)
    if (Option.isNone(prior)) {
      if (
        !row.value.enabled ||
        row.value.syncError !== undefined ||
        row.definition.trigger.type !== "manual"
      )
        return yield* new WorkflowRequestError({
          message: "This workflow is not enabled for manual starts."
        })
      yield* reserve(row, runId, { type: "manual" })
    }
    return yield* submit(runId)
  }, enablements.withLock)

  const cancel = Effect.fn("WorkflowManager.cancel")(function* (runId: WorkflowRunId) {
    yield* agents.withRun(
      runId,
      Effect.gen(function* () {
        yield* store.requestCancel(runId)
        const row = yield* store.byId(runId)
        if (!row.cancelling) return
        yield* agents.cancel(row.value.currentStep)
        const executionId = yield* DataWorkflow.executionId({
          run: workflowRunContextFields(row.value),
          definition: row.definition
        })
        yield* DataWorkflow.interrupt(executionId).pipe(
          Effect.provideService(WorkflowEngine.Engine, engine),
          Effect.catchDefect(() =>
            Effect.fail(
              new StoreError({ message: "The workflow engine could not confirm cancellation." })
            )
          )
        )
        yield* store.finishCancel(runId)
      })
    )
    return (yield* store.byId(runId)).value
  })

  const outcomeOf = Effect.fn("WorkflowManager.outcomeOf")(function* ({
    record
  }: EventEnvelope): Effect.fn.Return<WorkflowDeliveryOutcome, WorkflowRequestError | StoreError> {
    const { subscriber, event, id } = record
    if (subscriber.type !== "workflow") return { type: "undelivered", reason: "workflow_disabled" }
    const runId = WorkflowRunId.make(`event:${subscriber.enablementId}:${id}`)
    const prior = yield* store.readRun(runId)
    if (Option.isSome(prior)) {
      yield* submit(runId)
      return { type: "delivered" }
    }
    const found = yield* enablements.find(subscriber.enablementId)
    if (Option.isNone(found) || !found.value.value.enabled)
      return { type: "undelivered", reason: "workflow_disabled" }
    const { value, definition } = found.value
    if (value.syncing)
      return yield* new WorkflowRequestError({
        message: "The workflow's subscription is changing."
      })
    if (
      event.type === "unknown" ||
      value.syncError !== undefined ||
      value.workflowId !== subscriber.workflowId ||
      definition.trigger.type !== "event" ||
      !definition.trigger.kinds.includes(event.type) ||
      value.workstreamId !== event.workstreamId
    )
      return { type: "undelivered", reason: "workflow_moved" }
    if (yield* origins.ownWrite(record, value.workflowId))
      return { type: "undelivered", reason: "own_write" }

    yield* reserve(found.value, runId, { type: "event", event })
    yield* submit(runId)
    return { type: "delivered" }
  })

  const deliver = Effect.fn("WorkflowManager.deliver")(function* (envelope: EventEnvelope) {
    const { subscriber, id } = envelope.record
    if (subscriber.type !== "workflow" || subscriber.managerId !== enablements.managerId)
      return yield* enablements.advance(envelope.cursor)
    const outcome = yield* enablements.withLock(outcomeOf(envelope))
    yield* coordinator
      .manager((client) =>
        client.ReportWorkflowEventDelivery({
          managerId: enablements.managerId,
          enablementId: subscriber.enablementId,
          eventId: id,
          outcome,
          idempotencyKey: `event-delivery:${id}`
        })
      )
      .pipe(Effect.catchTag("EventDeliveryConflict", () => Effect.void))
    yield* enablements.advance(envelope.cursor)
  })

  const consumeEvents = Effect.gen(function* () {
    const after = yield* enablements.cursor
    if (Option.isNone(after)) return
    yield* coordinator
      .events(after.value.cursor, () => Effect.void, enablements.managerId)
      .pipe(Stream.runForEach(deliver))
  }).pipe(
    Effect.catch(() => Effect.logDebug("The workflow event stream will reconnect.")),
    Effect.catchDefect(() =>
      Effect.logDebug("The Coordinator did not accept the workflow event stream.")
    )
  )

  const reconcile = Effect.gen(function* () {
    for (const row of yield* store.pending) {
      yield* store.wake
      yield* (row.cancelling ? cancel(row.id) : submit(row.id)).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Workflow run update will retry", row.id, error._tag)
        )
      )
    }
  })

  yield* agents.recover()
  yield* Effect.gen(function* () {
    while (true) {
      yield* enablements.sync().pipe(Effect.ignore({ log: true }))
      yield* reconcile.pipe(Effect.ignore({ log: true }))
      yield* Effect.sleep(retryDelay)
    }
  }).pipe(Effect.forkScoped)
  yield* Effect.gen(function* () {
    while (true) {
      yield* consumeEvents
      yield* Effect.sleep(retryDelay)
    }
  }).pipe(Effect.forkScoped)

  return {
    manualStart,
    cancel,
    read: store.read,
    list: store.list,
    updates: store.updates,
    enable: enablements.enable,
    disable: enablements.disable,
    chooseVersion: enablements.chooseVersion,
    enablements: enablements.list
  }
})

/** Only the pinned inputs belong in the workflow's journal. */
const workflowRunContextFields = ({
  runId,
  workflowId,
  workflowName,
  enablementId,
  workstreamId,
  projectId,
  version,
  trigger
}: WorkflowRunContext): WorkflowRunContext => ({
  runId,
  workflowId,
  workflowName,
  enablementId,
  workstreamId,
  projectId,
  version,
  trigger
})

export class WorkflowManager extends Context.Service<
  WorkflowManager,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowManager") {
  static readonly layerNoDeps = Layer.effect(this, make)

  static readonly layer = this.layerNoDeps.pipe(
    Layer.provide(DataWorkflowLayer),
    Layer.provide([
      WorkflowStore.projection,
      WorkflowAgentSteps.steps,
      OutsideWrites.layerUnavailable
    ]),
    Layer.provide([WorkflowAgentSteps.layer, WorkflowEnablements.layer, WorkflowEventOrigin.layer]),
    Layer.provide(WorkflowStore.layer),
    Layer.provide(WorkflowEngine.layer)
  )
}
