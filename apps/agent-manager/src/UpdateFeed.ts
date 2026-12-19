import type {
  SessionId,
  SessionListCursor,
  SessionListUpdate,
  SessionNotFound,
  SessionUpdateEnvelope,
  StoreError
} from "@kunkodo/protocol"
import { Context, Effect, Latch, Layer, Option, Stream } from "effect"
import { SessionStore } from "./SessionStore.ts"
import { UpdateLog } from "./UpdateLog.ts"

// How many updates, or sessions, a subscriber takes from the store, and holds,
// at a time.
const pageSize = 100

/**
 * The live update stream of each session, and the one of the list of sessions.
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
 *
 * The list of sessions works the same way, on the sessions' revisions in place
 * of a log: a subscriber reads the sessions that changed after its revision,
 * and sleeps until one has. No session's log is read for it. While somebody
 * watches the list, a wake looks up the highest revision, once for all of
 * them, and wakes them only if it has grown: most writes are streamed output,
 * which changes no summary.
 */
export class UpdateFeed extends Context.Service<
  UpdateFeed,
  {
    /**
     * Call after every write to the session's log, once it is committed, and
     * once a session has been created.
     */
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
    /**
     * Every session whose summary changed after the cursor, as it is now, then
     * `caught_up` once, then each session again whenever its summary changes.
     * It does not end by itself.
     *
     * It has caught up once it has read as far as the list was when it
     * subscribed, or to its end. A session that changed meanwhile, and was not
     * read again by then, comes after `caught_up`, like any later change.
     *
     * It goes on from the cursor if that is one of this database, and not ahead
     * of it. Otherwise it sends every session, and says so in `caught_up`.
     */
    subscribeList(after?: SessionListCursor): Stream.Stream<SessionListUpdate, StoreError>
  }
>()("kunkodo/agent-manager/UpdateFeed") {
  static readonly layer = Layer.effect(
    UpdateFeed,
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      // One latch per subscriber, kept only as long as it is subscribed.
      const subscribers = new Map<SessionId, Set<Latch.Latch>>()
      const listSubscribers = new Set<Latch.Latch>()
      /** The highest revision that the list's subscribers were woken for. */
      let listRevision = 0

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

      const registerList = Effect.acquireRelease(
        Effect.gen(function* () {
          const news = yield* Latch.make()
          listSubscribers.add(news)
          return news
        }),
        (news) => Effect.sync(() => listSubscribers.delete(news))
      )

      // The revision is read after the write that it is called for has been
      // committed, and before anyone is woken. So a subscriber that is woken
      // finds that write, and one that is not has nothing new to find.
      const wakeList = Effect.suspend(() =>
        listSubscribers.size === 0
          ? Effect.void
          : sessions.listRevision.pipe(
              Effect.map((revision) => {
                const grown = revision > listRevision
                listRevision = Math.max(listRevision, revision)
                return grown
              }),
              // When in doubt, they look for themselves. The store has logged it.
              Effect.orElseSucceed(() => true),
              Effect.flatMap((grown) =>
                grown
                  ? Effect.forEach([...listSubscribers], (news) => news.open, { discard: true })
                  : Effect.void
              )
            )
      )

      const wake = (sessionId: SessionId) =>
        Effect.suspend(() =>
          Effect.forEach([...(subscribers.get(sessionId) ?? [])], (news) => news.open, {
            discard: true
          })
        ).pipe(Effect.andThen(wakeList))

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

      const subscribeList = (after?: SessionListCursor) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const storeId = yield* sessions.storeId
            // Where the list is now. Catching up is reading as far as this,
            // not as far as the list has got to meanwhile: with sessions that
            // go on changing, that could take for ever.
            const head = yield* sessions.listRevision
            // A revision ahead of this database is from another state of it,
            // such as before a backup was put back.
            const resumed =
              after !== undefined && after.storeId === storeId && after.revision <= head
            const news = yield* registerList
            let caughtUp = false
            return Stream.paginate(
              resumed ? after.revision : 0,
              Effect.fnUntraced(function* (from: number) {
                let afterRevision = from
                while (true) {
                  // Closed before reading, as for a session's log.
                  yield* news.close
                  const found = yield* sessions.listChanged({ afterRevision, limit: pageSize })
                  afterRevision = found.revision
                  const updates = found.sessions.map((listed): SessionListUpdate => ({
                    type: "session",
                    ...listed
                  }))
                  if (!caughtUp && (!found.more || afterRevision >= head)) {
                    caughtUp = true
                    updates.push({
                      type: "caught_up",
                      cursor: { storeId, revision: afterRevision },
                      snapshot: !resumed
                    })
                  }
                  if (updates.length > 0) return [updates, Option.some(afterRevision)] as const
                  if (!found.more) yield* news.await
                }
              })
            )
          })
        )

      return UpdateFeed.of({ wake, subscribe, subscribeList })
    })
  )
}
