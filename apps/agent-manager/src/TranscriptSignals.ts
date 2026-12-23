import type { SessionId } from "@kunkodo/protocol"
import { Context, Effect, Layer, type Scope } from "effect"

type Listener = (sessionId: SessionId) => Effect.Effect<void>

/** In-process wakeups for committed transcript rows. The rows stay durable in SQLite. */
export class TranscriptSignals extends Context.Service<
  TranscriptSignals,
  {
    listen(listener: Listener): Effect.Effect<void, never, Scope.Scope>
    appended(sessionId: SessionId): Effect.Effect<void>
  }
>()("kunkodo/agent-manager/TranscriptSignals") {
  static readonly layer = Layer.sync(this, () => {
    const listeners = new Set<Listener>()
    return TranscriptSignals.of({
      listen: (listener) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            listeners.add(listener)
          }),
          () =>
            Effect.sync(() => {
              listeners.delete(listener)
            })
        ),
      appended: (sessionId) =>
        Effect.suspend(() =>
          Effect.forEach([...listeners], (listener) => listener(sessionId), { discard: true })
        )
    })
  })
}
