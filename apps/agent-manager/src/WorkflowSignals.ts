import { Context, Effect, Latch, Layer } from "effect"

/** Local wakeups for durable work. SQLite remains the source after a restart. */
export class WorkflowSignals extends Context.Service<
  WorkflowSignals,
  {
    readonly changed: Latch.Latch
    /** The write tokens changed, or a Coordinator was connected to: it is to know whose they are. */
    readonly accounts: Latch.Latch
  }
>()("kunkodo/agent-manager/WorkflowSignals") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      return { changed: yield* Latch.make(), accounts: yield* Latch.make() }
    })
  )
}
