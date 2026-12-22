import { WorkflowSignals } from "./WorkflowSignals.ts"
import { createHash } from "node:crypto"
import {
  AgentEvent,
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
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { WorkflowAgentSteps } from "./WorkflowAgentSteps.ts"
import { WorkflowEnablements, type EnablementRow } from "./WorkflowEnablements.ts"
import { hasOwnWorkflowComment, WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { WorkflowStore } from "./WorkflowStore.ts"

const retryDelay = 1000
const maxRetryDelay = 30_000
const nextDelay = (delay: number) => Math.min(delay * 2, maxRetryDelay)

// Event input is durable. Preserve its shape and bound all strings, including
// open enum values from a Coordinator with newer event metadata.
const maxTriggerText = 2048
const boundTriggerText = (value: Schema.Json): Schema.Json => {
  if (typeof value === "string") return value.slice(0, maxTriggerText).toWellFormed()
  if (Array.isArray(value)) return value.map(boundTriggerText)
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, boundTriggerText(nested)])
    )
  return value
}
const readTriggerEvent = Schema.decodeUnknownEffect(AgentEvent)

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.Engine
  const store = yield* WorkflowStore
  const enablements = yield* WorkflowEnablements
  const agents = yield* WorkflowAgentSteps
  const coordinator = yield* CoordinatorConnection
  const origins = yield* WorkflowEventOrigin
  const signals = yield* WorkflowSignals

  const submit = Effect.fn("WorkflowManager.submit")(function* (id: WorkflowRunId) {
    const row = yield* store.byId(id)
    if (row.submitted || row.cancelling || row.value.endedAt !== null) return row.value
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
    if (
      event.type === "forge_comment_added" &&
      (event.author.trust === "engineer" || hasOwnWorkflowComment(event.body, value.workflowId))
    )
      return { type: "undelivered", reason: "own_write" }
    if (yield* origins.ownWrite(record, value.workflowId))
      return { type: "undelivered", reason: "own_write" }

    const triggerEvent = yield* readTriggerEvent(boundTriggerText(event)).pipe(
      Effect.mapError(
        () => new StoreError({ message: "The workflow event could not be saved as a trigger." })
      )
    )
    yield* reserve(found.value, runId, { type: "event", event: triggerEvent })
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

  let eventDelay = retryDelay
  const resetEventDelay = Effect.sync(() => {
    eventDelay = retryDelay
  })
  const consumeEvents = Effect.gen(function* () {
    const after = yield* enablements.cursor
    if (Option.isNone(after)) return
    let connectedAt: number | undefined
    yield* coordinator
      .events(
        after.value.cursor,
        () =>
          Effect.gen(function* () {
            connectedAt = yield* Clock.currentTimeMillis
          }),
        enablements.managerId
      )
      .pipe(
        Stream.runForEach((envelope) => deliver(envelope).pipe(Effect.tap(() => resetEventDelay))),
        Effect.ensuring(
          Effect.gen(function* () {
            // A quiet stream can refuse or close immediately after Health.
            // Require one retry interval before treating it as healthy.
            if (
              connectedAt !== undefined &&
              (yield* Clock.currentTimeMillis) - connectedAt >= retryDelay
            )
              yield* resetEventDelay
          })
        )
      )
  }).pipe(
    Effect.catch(() => Effect.logDebug("The workflow event stream will reconnect.")),
    Effect.catchDefect(() =>
      Effect.logDebug("The Coordinator did not accept the workflow event stream.")
    )
  )

  const reconcile = Effect.gen(function* () {
    let retry = false
    for (const row of yield* store.pending) {
      yield* store.wake
      yield* (row.cancelling ? cancel(row.id) : submit(row.id)).pipe(
        Effect.catch((error) => {
          retry = true
          return Effect.logWarning("Workflow run update will retry", row.id, error._tag)
        })
      )
    }
    return retry
  })

  yield* agents.recover()
  yield* Effect.gen(function* () {
    let delay = retryDelay
    while (true) {
      yield* signals.changed.close
      const syncing = yield* enablements
        .sync()
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Workflow subscriptions will retry", error).pipe(Effect.as(true))
          )
        )
      const pending = yield* reconcile.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Workflow runs will retry", error).pipe(Effect.as(true))
        )
      )
      if (syncing || pending) {
        yield* signals.changed.await.pipe(Effect.timeoutOption(delay))
        delay = nextDelay(delay)
      } else {
        delay = retryDelay
        yield* signals.changed.await
      }
    }
  }).pipe(Effect.forkScoped)
  yield* Effect.gen(function* () {
    // Read the cursor once at startup. The subscription transaction wakes an
    // idle reader only after committing its first cursor.
    if (Option.isNone(yield* enablements.cursor)) yield* signals.eventsReady.await
    while (true) {
      yield* consumeEvents
      yield* Effect.sleep(eventDelay)
      eventDelay = nextDelay(eventDelay)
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
