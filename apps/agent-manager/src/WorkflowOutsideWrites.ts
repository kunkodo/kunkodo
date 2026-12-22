import {
  type ForgeItemRef,
  forgeItemRefOf,
  integrationKeyOfHost,
  ManagerId,
  type WorkflowRunContext,
  type WorkflowStepOrigin,
  workflowCommentMarker,
  type WriteWorkflowPointerInput
} from "@kunkodo/protocol"
import { OutsideWrites, type WriteStep, WorkflowStepError } from "@kunkodo/workflow"
import { Effect, Layer } from "effect"
import { createHash } from "node:crypto"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { ForgeWriteHttp, ForgeWritePending, ForgeWriteRefused } from "./ForgeWriteHttp.ts"
import { forgeWriteApi, ForgeWriteTokens, jiraWriteApi } from "./ForgeWriteTokens.ts"
import { SessionStore } from "./SessionStore.ts"
import { type ApplyWrite, writeForge, writeJira } from "./WorkflowWriteActions.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkflowWritePointers } from "./WorkflowWritePointers.ts"
import { WorkflowWriteJournal } from "./WorkflowWriteJournal.ts"

const refused = (message: string) => new ForgeWriteRefused({ message })
const pending = () => new ForgeWritePending()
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
  const managerId = ManagerId.make(yield* sessions.storeId)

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

  const applyWrite = (
    key: string,
    run: WorkflowRunContext,
    origin: WorkflowStepOrigin,
    item: ForgeItemRef
  ): ApplyWrite =>
    Effect.fn("WorkflowOutsideWrites.applyWrite")(function* (identity, verify, plan) {
      const idempotencyKey = `${key}:${identity}`
      const prior = yield* journal.get(idempotencyKey)
      if (prior?.phase === "recorded") return
      if (prior?.phase === "refused" || prior?.phase === "confirmed")
        return yield* pointers.awaitPointer(idempotencyKey)
      if (prior?.phase === "pending") {
        // Only a positive reading settles a mutation whose reply was lost.
        const confirmed = yield* verify(prior.pointer.entry.action).pipe(
          Effect.catchTag("ForgeWriteRefused", () => Effect.fail(pending()))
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
        const beforeSend = journal.begin(idempotencyKey, run, pointer, mutation.state)
        const result = yield* mutation
          .send(beforeSend)
          .pipe(
            Effect.catchTag("ForgeWriteRefused", (failure) =>
              Effect.andThen(journal.discard(idempotencyKey, run), Effect.fail(failure))
            )
          )
        if (result === "absent") {
          yield* journal.discard(idempotencyKey, run)
          return
        }
      }
      yield* journal.advance(idempotencyKey, "confirmed").pipe(Effect.uninterruptible)
      yield* pointers.awaitPointer(idempotencyKey).pipe(
        // The durable pointer worker repeats an unconfirmed Coordinator call.
        Effect.catchTag("ForgeWritePending", () => Effect.void)
      )
    })

  const write = Effect.fn("WorkflowOutsideWrites.write")(
    function* (
      run: WorkflowRunContext,
      origin: WorkflowStepOrigin,
      step: WriteStep,
      comment: string | undefined
    ) {
      const key = stepKey(origin)
      const item = yield* target(key, run, step)
      const host = integrationKeyOfHost(new URL(item.url).host)?.host
      if (host === undefined)
        return yield* refused("Kunkodo could not recognise the write target's host.")
      const {
        value: { createdAt }
      } = yield* runs.byId(run.runId)
      const marker = workflowCommentMarker(managerId, run.workflowId, origin)
      const apply = applyWrite(key, run, origin, item)

      const attempt = http.serialized(
        host,
        Effect.gen(function* () {
          const token = yield* tokens.find(host)
          if (token === undefined || token.provider !== item.forge.provider) {
            if (yield* journal.needsConfirmation(key)) return yield* pending()
            return yield* refused(`No ${item.forge.provider} write token is set for ${host}.`)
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
        })
      )

      // Waiting for confirmation is cancellable. Release the host between
      // readings so that uncertainty on one item does not block others.
      for (let delay = 1000; ; delay = Math.min(60_000, delay * 2)) {
        const done = yield* attempt.pipe(
          Effect.as(true),
          Effect.catchTag("ForgeWritePending", () => Effect.succeed(false))
        )
        if (done) return { outcome: "done" } as const
        yield* Effect.sleep(delay)
      }
    },
    Effect.catchTags({
      ForgeWriteRefused: ({ message }) =>
        Effect.succeed({ outcome: "failed" as const, reason: message }),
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

  return OutsideWrites.of({ write })
})

export const WorkflowOutsideWrites = Layer.effect(OutsideWrites, make).pipe(
  Layer.provide(WorkflowWritePointers.layer),
  Layer.provide(WorkflowWriteJournal.layer)
)
