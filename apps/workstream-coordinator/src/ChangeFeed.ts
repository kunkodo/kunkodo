import type { ChangeEnvelope, StoreError } from "@kunkodo/protocol"
import { Context, Effect, Latch, Layer, Option, Stream } from "effect"
import { ChangeLog } from "./ChangeLog.ts"

// How many changes a subscriber takes from the store, and holds, at a time.
const pageSize = 100

/**
 * The live stream of the change log, as the Agent Manager's `UpdateFeed` is of
 * a session's (agent-manager-core 0013). A subscriber reads the log itself,
 * page by page, and at its end sleeps until it is woken to read on. `wake`
 * says only that there may be something new. So there is no seam between
 * replay and live changes, no gap or duplicate at it, and nothing queued for
 * a subscriber: one that is slow holds one page and delays nobody. The
 * subscribers are in memory, so only writes made by this process wake them
 * (`SingleProcess`).
 */
export class ChangeFeed extends Context.Service<
  ChangeFeed,
  {
    /** Call after every write to the log, once it is committed. */
    readonly wake: Effect.Effect<void>
    /**
     * The changes after the cursor (default 0): those in the log, then each
     * new one. It does not end by itself.
     */
    subscribe(afterCursor?: number): Stream.Stream<ChangeEnvelope, StoreError>
  }
>()("kunkodo/workstream-coordinator/ChangeFeed") {
  static readonly layer = Layer.effect(
    ChangeFeed,
    Effect.gen(function* () {
      const log = yield* ChangeLog
      // One latch per subscriber, kept only as long as it is subscribed.
      const subscribers = new Set<Latch.Latch>()

      const register = Effect.acquireRelease(
        Effect.gen(function* () {
          const news = yield* Latch.make()
          subscribers.add(news)
          return news
        }),
        (news) => Effect.sync(() => subscribers.delete(news))
      )

      const wake = Effect.suspend(() =>
        Effect.forEach([...subscribers], (news) => news.open, { discard: true })
      )

      const subscribe = (afterCursor = 0) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const news = yield* register
            return Stream.paginate(
              afterCursor,
              Effect.fnUntraced(function* (after: number) {
                while (true) {
                  // Closed before reading: what is written from here on opens
                  // it again, so it is either in this page or wakes us.
                  yield* news.close
                  const changes = yield* log.read({ afterCursor: after, limit: pageSize })
                  const last = changes.at(-1)
                  if (last !== undefined) return [changes, Option.some(last.cursor)] as const
                  yield* news.await
                }
              })
            )
          })
        )

      return ChangeFeed.of({ wake, subscribe })
    })
  )
}
