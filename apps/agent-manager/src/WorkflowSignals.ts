import { Context, Effect, Latch, Layer } from "effect"

/** Local wakeups for durable work. SQLite remains the source after a restart. */
export class WorkflowSignals extends Context.Service<
  WorkflowSignals,
  { readonly changed: Latch.Latch; readonly eventsReady: Latch.Latch }
>()("kunkodo/agent-manager/WorkflowSignals") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      return { changed: yield* Latch.make(), eventsReady: yield* Latch.make() }
    })
  )
}
