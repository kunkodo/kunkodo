import { Cause, Context, Effect, Layer, Semaphore } from "effect"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { serveFairly } from "./FairRetries.ts"
import { ForgeWritePending, ForgeWriteRefused } from "./ForgeWriteHttp.ts"
import { WorkflowWriteJournal } from "./WorkflowWriteJournal.ts"

const rejectedPointer =
  "The outside write was made, but the Coordinator rejected its pointer entry."

const make = Effect.gen(function* () {
  const coordinator = yield* CoordinatorConnection
  const journal = yield* WorkflowWriteJournal
  const lock = yield* Semaphore.make(1)
  const deliver = Effect.fn("WorkflowWritePointers.deliver")(function* (key: string) {
    const row = yield* journal.get(key)
    if (row?.phase !== "confirmed") return row?.phase
    const delivered = yield* coordinator
      .manager((client) => client.WriteWorkflowPointer(row.pointer))
      .pipe(
        Effect.as(true),
        Effect.catchTags({
          CoordinatorConnectionError: () => Effect.fail(new ForgeWritePending()),
          StoreError: () => Effect.fail(new ForgeWritePending())
        }),
        Effect.catch((error) =>
          error._tag === "ForgeWritePending"
            ? Effect.fail(error)
            : Effect.logWarning(rejectedPointer, { key, problem: error._tag }).pipe(
                Effect.as(false)
              )
        )
      )
    const phase = delivered ? "recorded" : "refused"
    yield* journal.advance(key, phase)
    return phase
  }, lock.withPermits(1))

  const awaitPointer = Effect.fn("WorkflowWritePointers.awaitPointer")(function* (key: string) {
    if ((yield* deliver(key)) === "refused")
      return yield* new ForgeWriteRefused({ message: rejectedPointer })
  })

  // A confirmed mutation keeps its pointer even if the run is cancelled,
  // interrupted or its write token is removed meanwhile.
  yield* serveFairly({
    name: "workflow pointer worker",
    due: journal.duePointers,
    keyOf: ({ key }) => key,
    changed: journal.changed,
    run: ({ key }) => deliver(key).pipe(Effect.asVoid)
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("The workflow pointer worker stopped", cause)
    ),
    Effect.forkScoped
  )

  return { awaitPointer }
})

export class WorkflowWritePointers extends Context.Service<
  WorkflowWritePointers,
  Effect.Success<typeof make>
>()("kunkodo/agent-manager/WorkflowWritePointers") {
  static readonly layer = Layer.effect(this, make)
}
