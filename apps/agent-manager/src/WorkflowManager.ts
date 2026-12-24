import { WorkflowOutsideWrites, WorkflowWriteRuntime } from "./WorkflowOutsideWrites.ts"
import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"
import { createHash } from "node:crypto"
import {
  type EnablementId,
  type EventEnvelope,
  type IdempotencyKey,
  type MemberId,
  type NamedMember,
  type WorkflowDeliveryOutcome,
  type WorkflowFeedPosition,
  type WorkflowDefinitionInput,
  WorkflowRunContext,
  type WorkflowTriggerInput,
  WorkflowRequestError,
  WorkflowRunId,
  type WorkflowRunPage,
  type WorkflowRunPageCursor,
  StoreError
} from "@kunkodo/protocol"
import { DataWorkflow, DataWorkflowLayer, WorkflowEngine } from "@kunkodo/workflow"
import { Clock, Context, Effect, Layer, Option, Stream } from "effect"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { laterDefinition } from "./PinnedDefinition.ts"
import { WorkflowAgentSteps } from "./WorkflowAgentSteps.ts"
import { WorkflowEnablements, type EnablementRow } from "./WorkflowEnablements.ts"
import { hasWorkflowComment, WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { shownRun, WorkflowStore } from "./WorkflowStore.ts"

const retryDelay = 1000
const maxRetryDelay = 30_000

/**
 * Whether a comment is the engineer's own, `self` being whose machine this is
 * at the Coordinator (team-coordinator 0025). What a teammate writes is an
 * outside comment. One with `engineer` trust and no member named can be
 * anyone's, theirs among them, so it is taken for theirs: a run missed is seen
 * and can be put right, and one that starts itself again is not.
 */
const isOwnComment = (
  { trust, member }: { readonly trust: string; readonly member?: NamedMember },
  self: MemberId | undefined
) => trust === "engineer" && (member === undefined || self === undefined || member.id === self)

const nextDelay = (delay: number) => Math.min(delay * 2, maxRetryDelay)

const make = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.Engine
  const store = yield* WorkflowStore
  const enablements = yield* WorkflowEnablements
  const agents = yield* WorkflowAgentSteps
  const writes = yield* WorkflowWriteRuntime
  const coordinator = yield* CoordinatorConnection
  const cursors = yield* CoordinatorEventStore
  const origins = yield* WorkflowEventOrigin
  const signals = yield* WorkflowSignals
  const storeId = enablements.storeId

  const submit = Effect.fn("WorkflowManager.submit")(function* (id: WorkflowRunId) {
    const row = yield* store.byId(id)
    if (row.submitted || row.cancelling || row.value.endedAt !== null) return row.value
    const run = workflowRunContextFields(row.value)
    if ("later" in row.definition) {
      yield* store.projection
        .endRun(run, laterDefinition)
        .pipe(Effect.mapError(({ reason }) => new StoreError({ message: reason })))
      return (yield* store.byId(id)).value
    }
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

  const reserve = (
    row: EnablementRow,
    definition: WorkflowDefinitionInput,
    runId: WorkflowRunId,
    trigger: WorkflowTriggerInput
  ) => {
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
      definition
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
      const { definition } = row
      if ("later" in definition)
        return yield* new WorkflowRequestError({ message: laterDefinition })
      if (
        !row.value.enabled ||
        row.value.syncError !== undefined ||
        definition.trigger.type !== "manual"
      )
        return yield* new WorkflowRequestError({
          message: "This workflow is not enabled for manual starts."
        })
      yield* reserve(row, definition, runId, { type: "manual", key })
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
        const reason = yield* writes.stop(runId, row.value.currentStep)
        yield* agents.cancel(row.value.currentStep)
        const executionId = yield* DataWorkflow.executionId({
          run: workflowRunContextFields(row.value),
          // Its id is the run's alone, whatever the run does.
          definition: row.definition as WorkflowDefinitionInput
        })
        yield* DataWorkflow.interrupt(executionId).pipe(
          Effect.provideService(WorkflowEngine.Engine, engine),
          Effect.catchDefect(() =>
            Effect.fail(
              new StoreError({ message: "The workflow engine could not confirm cancellation." })
            )
          )
        )
        yield* store.finishCancel(runId, reason)
      })
    )
    return shownRun((yield* store.byId(runId)).value)
  })

  const outcomeOf = Effect.fn("WorkflowManager.outcomeOf")(function* (
    { record }: EventEnvelope,
    self: MemberId | undefined
  ): Effect.fn.Return<WorkflowDeliveryOutcome | undefined, WorkflowRequestError | StoreError> {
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
    // Left pending, as a session's event of an unknown kind is.
    if ("later" in definition) return undefined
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
      // Nor does what a run posted, whoever's: two workflows that each answer
      // comments would go on answering each other.
      (isOwnComment(event.author, self) || hasWorkflowComment(event.body))
    )
      return { type: "undelivered", reason: "own_write" }
    if (yield* origins.ownWrite(record, value.workflowId))
      return { type: "undelivered", reason: "own_write" }

    yield* reserve(found.value, definition, runId, { type: "event", event })
    yield* submit(runId)
    return { type: "delivered" }
  })

  const deliver = Effect.fn("WorkflowManager.deliver")(function* (
    envelope: EventEnvelope,
    self: MemberId | undefined,
    advance: Effect.Effect<void, StoreError>
  ) {
    const { subscriber, id } = envelope.record
    // The other events of the stream, its sessions', have a reader of their
    // own. Every workflow's is of one enabled on this machine: the Coordinator
    // goes by the connection, and names the Agent Manager as it was enrolled.
    if (subscriber.type !== "workflow") return yield* advance
    // Whatever becomes of the event, it says how the item is now.
    yield* origins.observe(envelope.record)
    const outcome = yield* enablements.withLock(outcomeOf(envelope, self))
    if (outcome === undefined) {
      yield* Effect.logWarning(
        `Workflow event ${id} remains pending: its workflow's version is from a later Kunkodo.`
      )
      return yield* advance
    }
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
    yield* advance
  })

  let eventDelay = retryDelay
  const resetEventDelay = Effect.sync(() => {
    eventDelay = retryDelay
  })
  const consumeEvents = Effect.gen(function* () {
    // Nothing to read until the first subscription is confirmed.
    if (!(yield* cursors.hasRead("workflows"))) return yield* Effect.never
    let logId = ""
    let self: MemberId | undefined
    let position = 0
    let connectedAt: number | undefined
    yield* coordinator
      .events(
        (log) =>
          Effect.gen(function* () {
            connectedAt = yield* Clock.currentTimeMillis
            logId = log.id
            self = log.memberId
            position = yield* cursors.resume("workflows", log)
            return position
          }),
        enablements.managerId
      )
      .pipe(
        Stream.runForEach((envelope) =>
          Effect.gen(function* () {
            const { cursor } = envelope
            yield* deliver(envelope, self, cursors.advance("workflows", logId, position, cursor))
            position = cursor
            yield* resetEventDelay
          })
        ),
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
    // A confirmed subscription that has set the cursor or moved it back, or a
    // log found to have gone back: the reader starts again from there.
    const { workflows: rewound } = cursors.rewound
    while (true) {
      yield* rewound.close
      const moved = yield* Effect.raceFirst(
        Effect.as(consumeEvents, false),
        Effect.as(rewound.await, true)
      )
      if (moved) continue
      yield* Effect.sleep(eventDelay)
      eventDelay = nextDelay(eventDelay)
    }
  }).pipe(Effect.forkScoped)

  return {
    manualStart,
    cancel,
    read: store.read,
    answer: (runId: WorkflowRunId) =>
      Effect.map(store.answer(runId), ({ run, cursor }) => ({
        run,
        position: { storeId, cursor }
      })),
    list: (after?: WorkflowRunPageCursor) =>
      Effect.map(store.list(after ?? null), ({ cursor, ...page }): WorkflowRunPage => ({
        ...page,
        position: { storeId, cursor }
      })),
    updates: (after?: WorkflowFeedPosition) =>
      store.updates(after === undefined ? 0 : after.storeId === storeId ? after.cursor : null),
    enable: enablements.enable,
    disable: enablements.disable,
    chooseVersion: enablements.chooseVersion,
    enablements: enablements.list,
    listSoloPins: enablements.listSoloPins,
    enablementAnswer: enablements.answer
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
    Layer.provide([WorkflowStore.projection, WorkflowAgentSteps.steps, WorkflowOutsideWrites]),
    Layer.provide([WorkflowAgentSteps.layer, WorkflowEnablements.layer, WorkflowEventOrigin.layer]),
    Layer.provide(WorkflowStore.layer),
    Layer.provide(
      Layer.unwrap(
        Effect.map(workflowCoordinatorScope, (scope) =>
          scope === ""
            ? WorkflowEngine.layer
            : WorkflowEngine.layerWithPrefix(`kunkodo_workflow_${scope}`)
        )
      )
    )
  )
}
