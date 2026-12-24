import {
  type ForgeItemRef,
  forgeItemRefOf,
  integrationKeyOfHost,
  KnownForgeProvider,
  ManagerId,
  StoreError,
  type WorkflowRunContext,
  type WorkflowRunId,
  type WorkflowWriteResult,
  type WorkflowStepOrigin,
  workflowCommentMarker,
  type WriteWorkflowPointerInput
} from "@kunkodo/protocol"
import { OutsideWrites, type WriteStep, WorkflowStepError } from "@kunkodo/workflow"
import { Clock, Context, Effect, Fiber, FiberMap, Layer, Schema } from "effect"
import { createHash } from "node:crypto"
import { CoordinatorConnection, coordinatorTime } from "./CoordinatorConnection.ts"
import { ForgeWriteHttp, ForgeWritePending, ForgeWriteRefused } from "./ForgeWriteHttp.ts"
import { forgeWriteApi, ForgeWriteTokens, jiraWriteApi } from "./ForgeWriteTokens.ts"
import { SessionStore } from "./SessionStore.ts"
import { type ApplyWrite, writeForge, writeJira } from "./WorkflowWriteActions.ts"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkflowWritePointers } from "./WorkflowWritePointers.ts"
import { WorkflowWriteJournal } from "./WorkflowWriteJournal.ts"

const refused = (message: string) => new ForgeWriteRefused({ message })
const pending = () => new ForgeWritePending()
const confirmationTime = 60 * 60_000
const settlementTime = "15 seconds"
const providerName = { github: "GitHub", gitea: "Gitea", jira: "Jira" } as const

const confirmationReason = (url: string) =>
  `Kunkodo could not confirm the write. Check ${url} to see whether it landed.`

const confirmationRemaining = (sentAt: number) =>
  Clock.currentTimeMillis.pipe(Effect.map((now) => sentAt + confirmationTime - now))

const stepKey = ({ runId, stepId, iteration }: WorkflowStepOrigin) =>
  `workflow-write:${createHash("sha256")
    .update(JSON.stringify([runId, stepId, iteration]))
    .digest("hex")}`

const make = Effect.gen(function* () {
  const coordinator = yield* CoordinatorConnection
  const sessions = yield* SessionStore
  const runs = yield* WorkflowStore
  const tokens = yield* ForgeWriteTokens
  const journal = yield* WorkflowWriteJournal
  const pointers = yield* WorkflowWritePointers
  const http = yield* ForgeWriteHttp
  const origins = yield* WorkflowEventOrigin
  const managerId = ManagerId.make(yield* sessions.storeId)
  const active = yield* FiberMap.make<WorkflowRunId, WorkflowWriteResult, WorkflowStepError>()

  const target = Effect.fn("WorkflowOutsideWrites.target")(
    function* (key: string, run: WorkflowRunContext, step: WriteStep) {
      const pinned = yield* journal.getTarget(key)
      if (pinned !== undefined) return pinned
      const event = run.trigger.type === "event" ? run.trigger.event : undefined
      const address =
        step.target.type === "address"
          ? step.target.url
          : event !== undefined && "item" in event
            ? event.item.url
            : undefined
      if (address === undefined) return yield* refused("This run's trigger does not name an item.")

      const { hosts } = yield* coordinator.manager((client) => client.ListJiraSites())
      const item = forgeItemRefOf(address, new Set(hosts))
      if (item === undefined || (item.kind !== "issue" && item.kind !== "pull-request"))
        return yield* refused("The write needs a recognised pull request, issue or Jira issue.")

      if (step.target.type === "address") {
        const linked = yield* coordinator.manager((client) =>
          client.IsWorkflowItemLinked({ workstreamId: run.workstreamId, address: item.url })
        )
        if (!linked)
          return yield* refused("This item is no longer linked from the workflow's workstream.")
      }
      return yield* journal.pinTarget(key, item)
    },
    Effect.catchTag("CoordinatorConnectionError", () =>
      Effect.fail(refused("Kunkodo could not check the write target with the Coordinator."))
    )
  )

  // The durable worker repeats an unconfirmed Coordinator call. The
  // provider write is already confirmed, including when the activity replays.
  const recordPointer = (key: string) =>
    pointers.awaitPointer(key).pipe(Effect.catchTag("ForgeWritePending", () => Effect.void))

  // What a reading after a lost answer says of the write is kept for its
  // receipt, at the Coordinator's time. Without that time it says nothing: the
  // receipt holds on, as with no reading at all.
  const readBack = <E>(idempotencyKey: string, verify: Effect.Effect<boolean, E>) =>
    Effect.tap(verify, (landed) =>
      landed
        ? Effect.void
        : coordinatorTime(coordinator).pipe(
            Effect.flatMap((at) => origins.readUnmade(idempotencyKey, at)),
            Effect.catchTag("CoordinatorConnectionError", () => Effect.void)
          )
    )
  /** The write is no longer waited for: its receipt goes by the last reading of it. */
  const giveUp = Effect.fn("WorkflowOutsideWrites.giveUp")(function* (key: string) {
    const sent = yield* journal.pendingWrite(key)
    if (sent !== undefined) yield* origins.giveUp(sent.pointer.idempotencyKey)
  })

  const applyWrite = (
    key: string,
    run: WorkflowRunContext,
    origin: WorkflowStepOrigin,
    item: ForgeItemRef,
    createdAt: number
  ): ApplyWrite =>
    Effect.fn("WorkflowOutsideWrites.applyWrite")(function* (identity, verify, plan) {
      const idempotencyKey = `${key}:${identity}`
      const prior = yield* journal.get(idempotencyKey)
      if (prior?.phase === "recorded") return
      if (prior?.phase === "refused" || prior?.phase === "confirmed")
        return yield* recordPointer(idempotencyKey)
      if (prior?.phase === "pending") {
        // This deadline belongs to the pending mutation. The step may
        // have more writes to make once it is confirmed.
        const remaining = yield* confirmationRemaining(prior.sentAt ?? createdAt)
        const reading = readBack(idempotencyKey, verify(prior.pointer.entry.action))
        if (remaining <= 0) {
          // Too late to confirm it, as after a long stop: only for its receipt.
          yield* reading.pipe(
            Effect.timeoutOption(settlementTime),
            Effect.catchTag("ForgeWriteRefused", () => Effect.void)
          )
          return yield* refused(confirmationReason(item.url))
        }
        const confirmed = yield* reading.pipe(
          Effect.catchTag("ForgeWriteRefused", () => Effect.fail(pending())),
          Effect.timeoutOrElse({
            duration: remaining,
            orElse: () => Effect.fail(refused(confirmationReason(item.url)))
          })
        )
        if (!confirmed) return yield* pending()
      } else {
        const mutation = yield* plan
        if (mutation === undefined) return
        const { enablementId, workflowId, version, workstreamId } = run
        const pointer: WriteWorkflowPointerInput = {
          enablementId,
          workflowId,
          version,
          workstreamId,
          idempotencyKey,
          entry: {
            run: { managerId, ...origin },
            action: mutation.action,
            link: { kind: item.kind, target: item.url, forge: item.forge }
          }
        }
        const beforeSend = runs
          .writable(run.runId)
          .pipe(
            Effect.mapError((error) =>
              error._tag === "StoreError" ? error : refused("This workflow run has stopped.")
            )
          )
        // A receipt says from when the state is the workflow's own, by the
        // clock that the item's events are recorded by. Asked first: the write
        // can only land later.
        const begin = Effect.gen(function* () {
          const { state } = mutation
          const receipt =
            state === undefined
              ? undefined
              : {
                  write: state,
                  at: yield* coordinatorTime(coordinator).pipe(
                    Effect.mapError(() =>
                      refused(
                        "Kunkodo could not ask the Coordinator for the time of the write, so it was not made."
                      )
                    )
                  )
                }
          yield* beforeSend
          yield* journal.begin(idempotencyKey, run, pointer, receipt)
        })
        const discard = journal.discard(idempotencyKey)
        const result = yield* mutation.send({
          beforeSend: begin,
          afterRefusal: discard
        })
        if (result === "absent") return
      }
      yield* journal.advance(idempotencyKey, "confirmed").pipe(Effect.uninterruptible)
      if (prior?.phase === "pending")
        yield* runs
          .setWriteState(origin, "running")
          .pipe(Effect.mapError(({ reason }) => new StoreError({ message: reason })))
      yield* recordPointer(idempotencyKey)
    })

  const write = Effect.fn("WorkflowOutsideWrites.write")(
    function* (
      run: WorkflowRunContext,
      origin: WorkflowStepOrigin,
      step: WriteStep,
      comment: string | undefined
    ) {
      const { createdAt, state } = yield* runs.writable(run.runId)
      const key = stepKey(origin)
      const item = yield* target(key, run, step)
      const host = integrationKeyOfHost(new URL(item.url).host)?.host
      if (host === undefined)
        return yield* refused("Kunkodo could not recognise the write target's host.")
      // A restart can follow journal confirmation and precede the run update.
      if (state === "confirming" && (yield* journal.pendingWrite(key)) === undefined)
        yield* runs.setWriteState(origin, "running")
      const marker = workflowCommentMarker(managerId, run.workflowId, origin)
      const apply = applyWrite(key, run, origin, item, createdAt)

      const attempt = http.serialized(
        host,
        Effect.gen(function* () {
          const token = yield* tokens.find(host)
          if (token === undefined || token.provider !== item.forge.provider) {
            if ((yield* journal.pendingWrite(key)) !== undefined) return yield* pending()
            const provider = item.forge.provider
            return yield* refused(
              Schema.is(KnownForgeProvider)(provider)
                ? `No ${providerName[provider]} write token for ${host}.`
                : `No write token for ${host}.`
            )
          }
          if (token.provider === "jira")
            yield* writeJira(
              jiraWriteApi(http, token),
              item,
              step,
              comment,
              marker,
              createdAt,
              apply
            )
          else
            yield* writeForge(
              forgeWriteApi(http, token),
              item,
              step,
              comment,
              marker,
              createdAt,
              apply
            )
        }),
        journal.countRefusal(key)
      )

      // Waiting for confirmation is cancellable. Release the host between
      // readings so that uncertainty on one item does not block others.
      for (let delay = 1000; ; delay = Math.min(60_000, delay * 2)) {
        const done = yield* attempt.pipe(
          Effect.as(true),
          Effect.catchTag("ForgeWritePending", () => Effect.succeed(false))
        )
        if (done) return { outcome: "done" } as const
        yield* runs.setWriteState(origin, "confirming")
        const sent = yield* journal.pendingWrite(key)
        const left =
          sent === undefined ? delay : yield* confirmationRemaining(sent.sentAt ?? createdAt)
        if (left <= 0) return yield* refused(confirmationReason(item.url))
        yield* Effect.sleep(Math.min(delay, left))
      }
    },
    (writing, _run, origin) =>
      writing.pipe(
        Effect.catchTag("ForgeWriteRefused", ({ message }) =>
          Effect.as(giveUp(stepKey(origin)), { outcome: "failed" as const, reason: message })
        )
      ),
    Effect.catchTags({
      StoreError: () =>
        Effect.fail(
          new WorkflowStepError({ reason: "Kunkodo could not keep the workflow's outside write." })
        ),
      WorkflowRequestError: () =>
        Effect.fail(
          new WorkflowStepError({
            reason: "Kunkodo could not read the run for this outside write."
          })
        )
    })
  )

  const ownedWrite: OutsideWrites["Service"]["write"] = Effect.fn(
    "WorkflowOutsideWrites.ownedWrite"
  )(function* (run, origin, step, comment) {
    const fiber = yield* FiberMap.run(active, run.runId, write(run, origin, step, comment), {
      onlyIfMissing: true
    })
    return yield* Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
  })

  const stop = Effect.fn("WorkflowOutsideWrites.stop")(function* (
    runId: WorkflowRunId,
    origin: WorkflowStepOrigin | null
  ) {
    yield* FiberMap.remove(active, runId)
    if (origin === null) return
    const key = stepKey(origin)
    const sent = yield* journal.pendingWrite(key)
    if (sent === undefined) return
    const { idempotencyKey, entry } = sent.pointer
    const { value, definition } = yield* runs.byId(runId)
    const item = yield* journal.getTarget(key)
    const step =
      "later" in definition
        ? undefined
        : definition.steps.find((candidate) => candidate.id === origin.stepId)
    // Keep the unconfirmed row pending so a restart before saving
    // cancellation can still retry the read-back.
    const address = item?.url ?? entry.link.target
    const host = integrationKeyOfHost(new URL(address).host)?.host
    if (item === undefined || step?.type !== "write" || host === undefined)
      return confirmationReason(address)
    const marker = workflowCommentMarker(managerId, value.workflowId, origin)
    let landed = false
    const verifyOnly: ApplyWrite = Effect.fn("WorkflowOutsideWrites.verifyCancelled")(
      function* (identity, verify) {
        if (`${key}:${identity}` === idempotencyKey)
          landed = yield* readBack(idempotencyKey, verify(entry.action))
      }
    )
    const read = http.serialized(
      host,
      Effect.gen(function* () {
        const token = yield* tokens.find(host)
        if (token === undefined || token.provider !== item.forge.provider) return
        if (token.provider === "jira")
          yield* writeJira(
            jiraWriteApi(http, token),
            item,
            step,
            undefined,
            marker,
            value.createdAt,
            verifyOnly
          )
        else
          yield* writeForge(
            forgeWriteApi(http, token),
            item,
            step,
            undefined,
            marker,
            value.createdAt,
            verifyOnly
          )
      })
    )
    yield* read.pipe(
      Effect.catchTags({
        ForgeWriteRefused: () => Effect.void,
        ForgeWritePending: () => Effect.void
      }),
      Effect.timeoutOption(settlementTime)
    )
    if (!landed) {
      yield* giveUp(key)
      return confirmationReason(address)
    }
    yield* journal.advance(idempotencyKey, "confirmed")
  })

  return { write: ownedWrite, stop }
})

export class WorkflowWriteRuntime extends Context.Service<
  WorkflowWriteRuntime,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowWriteRuntime") {
  static readonly layer = Layer.effect(this, make).pipe(
    Layer.provide(WorkflowWritePointers.layer),
    Layer.provide(WorkflowWriteJournal.layer)
  )
}

export const WorkflowOutsideWrites = Layer.effect(
  OutsideWrites,
  Effect.map(WorkflowWriteRuntime, ({ write }) => OutsideWrites.of({ write }))
).pipe(Layer.provideMerge(WorkflowWriteRuntime.layer))
