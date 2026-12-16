import type {
  SessionId,
  SessionNotFound,
  SessionUpdateEnvelope,
  StoreError
} from "@kunkodo/protocol"
import { Context, Effect, Latch, Layer, Option, Stream } from "effect"
import { UpdateLog } from "./UpdateLog.ts"

// How many updates a subscriber takes from the log, and holds, at a time.
const pageSize = 100

/**
 * The live update stream of each session.
 *
 * A subscriber reads the session's log, page by page, and at the end of it
 * sleeps until it is woken to read on. `wake` says only that there may be
 * something new. The log is the one source of what is sent, for replay and for
 * live updates alike, so:
 *
 * - There is no seam between the two, and no gap or duplicate at it. Updates
 *   arrive in cursor order even if wakes do not.
 * - Nothing is queued for a subscriber. One that is slow or stuck holds up to
 *   one page, delays nobody, and reads on from its own cursor when it is ready.
 */
export class UpdateFeed extends Context.Service<
  UpdateFeed,
  {
    /** Call after every write to the session's log, once it is committed. */
    wake(sessionId: SessionId): Effect.Effect<void>
    /**
     * The session's updates after the cursor (default 0): those in the log,
     * then each new one. It does not end by itself, not even when the session
     * is closed: removing its worktree is logged after that.
     */
    subscribe(
      sessionId: SessionId,
      afterCursor?: number
    ): Stream.Stream<SessionUpdateEnvelope, SessionNotFound | StoreError>
  }
>()("kunkodo/agent-manager/UpdateFeed") {
  static readonly layer = Layer.effect(
    UpdateFeed,
    Effect.gen(function* () {
      const log = yield* UpdateLog
      // One latch per subscriber, kept only as long as it is subscribed.
      const subscribers = new Map<SessionId, Set<Latch.Latch>>()

      const register = (sessionId: SessionId) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const news = yield* Latch.make()
            const others = subscribers.get(sessionId)
            if (others === undefined) subscribers.set(sessionId, new Set([news]))
            else others.add(news)
            return news
          }),
          (news) =>
            Effect.sync(() => {
              const all = subscribers.get(sessionId)
              all?.delete(news)
              if (all?.size === 0) subscribers.delete(sessionId)
            })
        )

      const wake = (sessionId: SessionId) =>
        Effect.suspend(() =>
          Effect.forEach([...(subscribers.get(sessionId) ?? [])], (news) => news.open, {
            discard: true
          })
        )

      const subscribe = (sessionId: SessionId, afterCursor = 0) =>
        Stream.unwrap(
          Effect.gen(function* () {
            // Only to fail when there is no such session: `read` cannot tell.
            yield* log.readPage(sessionId, { limit: 1 })
            const news = yield* register(sessionId)
            return Stream.paginate(
              afterCursor,
              Effect.fnUntraced(function* (after: number) {
                while (true) {
                  // Closed before reading: what is written from here on opens
                  // it again, so it is either in this page or wakes us.
                  yield* news.close
                  const updates = yield* log.read(sessionId, {
                    afterCursor: after,
                    limit: pageSize
                  })
                  const last = updates.at(-1)
                  if (last !== undefined) return [updates, Option.some(last.cursor)] as const
                  yield* news.await
                }
              })
            )
          })
        )

      return UpdateFeed.of({ wake, subscribe })
    })
  )
}
