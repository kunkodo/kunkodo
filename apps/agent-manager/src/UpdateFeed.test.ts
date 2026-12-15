import { assert, layer } from "@effect/vitest"
import { MessageId, type SessionId, type SessionUpdateEnvelope } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Layer, References, Stream } from "effect"
import { IdGenerator } from "./IdGenerator.ts"
import { SessionStore } from "./SessionStore.ts"
import { quiet } from "./test/TestManager.ts"
import { seedProject, seedSession, TestStores } from "./test/TestStores.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { UpdateLog } from "./UpdateLog.ts"

const append = Effect.fnUntraced(function* (sessionId: SessionId, count: number) {
  const log = yield* UpdateLog
  const feed = yield* UpdateFeed
  for (let i = 0; i < count; i++) {
    yield* log.append(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: MessageId.make("msg_1"),
      content: { type: "text", text: `${i}` }
    })
    yield* feed.wake(sessionId)
  }
})

const cursors = (envelopes: ReadonlyArray<SessionUpdateEnvelope>) =>
  envelopes.map(({ cursor }) => cursor)

const from = (after: number, to: number) =>
  Array.from({ length: to - after }, (_, i) => after + 1 + i)

const TestFeed = UpdateFeed.layer.pipe(Layer.provideMerge(TestStores))

layer(TestFeed, { buildPerTest: true })("UpdateFeed", (it) => {
  it.effect(
    "replays and goes on live, with no gap and no duplicate, for every subscriber",
    () =>
      Effect.gen(function* () {
        const feed = yield* UpdateFeed
        const { id } = yield* seedSession((yield* seedProject()).id)
        yield* append(id, 150)

        // They join one after another while the session is being written to, at
        // cursors before, at and after the end of the log as it is then.
        const total = 300
        const starts = [0, 50, 99, 149, 150, 151, 299]
        const read = yield* Effect.all(
          [
            Effect.as(append(id, total - 150), []),
            ...starts.map((after, i) =>
              Effect.forEach(Array.from({ length: i * 150 }), () => Effect.yieldNow).pipe(
                Effect.andThen(
                  feed.subscribe(id, after).pipe(Stream.take(total - after), Stream.runCollect)
                ),
                Effect.map(cursors)
              )
            )
          ],
          { concurrency: "unbounded" }
        ).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1))

        assert.deepStrictEqual(
          read.slice(1),
          starts.map((after) => from(after, total))
        )
      }),
    30_000
  )

  it.effect(
    "misses no update that comes just as it runs out of them",
    () =>
      Effect.gen(function* () {
        const feed = yield* UpdateFeed
        const { id } = yield* seedSession((yield* seedProject()).id)
        yield* append(id, 1)

        // One update and no other to wake it later, at every step of a
        // subscriber's last look at the log.
        for (let steps = 0; steps < 300; steps++) {
          const head = steps + 1
          const live = yield* feed
            .subscribe(id, head)
            .pipe(
              Stream.take(1),
              Stream.runCollect,
              Effect.provideService(References.MaxOpsBeforeYield, 1),
              Effect.forkChild({ startImmediately: true })
            )
          yield* Effect.forEach(Array.from({ length: steps }), () => Effect.yieldNow)
          yield* append(id, 1)
          assert.deepStrictEqual(cursors(yield* Fiber.join(live)), [head + 1])
        }
      }),
    30_000
  )

  it.effect("neither waits for a stuck subscriber nor loses anything for it", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const { id } = yield* seedSession((yield* seedProject()).id)
      yield* append(id, 1)

      const stuck = yield* Deferred.make<void>()
      const reached = yield* Deferred.make<void>()
      const slow = yield* feed.subscribe(id).pipe(
        Stream.tap(() =>
          Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(stuck)))
        ),
        Stream.take(1001),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.await(reached)

      // Writers and other subscribers go on.
      yield* append(id, 1000)
      const quick = yield* feed.subscribe(id).pipe(Stream.take(1001), Stream.runCollect)
      assert.deepStrictEqual(cursors(quick), from(0, 1001))

      yield* Deferred.succeed(stuck, undefined)
      assert.deepStrictEqual(cursors(yield* Fiber.join(slow)), from(0, 1001))
    })
  )

  it.effect("stays open on a closed session, whose worktree may still be removed", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const sessions = yield* SessionStore
      const { id } = yield* seedSession((yield* seedProject()).id)
      yield* sessions.close(id)

      const live = yield* feed
        .subscribe(id)
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }))
      yield* quiet
      assert.isUndefined(live.pollUnsafe())

      yield* sessions.markWorktreeRemoved(id)
      yield* feed.wake(id)
      assert.deepStrictEqual(cursors(yield* Fiber.join(live)), [1, 2])
    })
  )

  it.effect("fails for a session that does not exist", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const sessionId = yield* (yield* IdGenerator).sessionId
      const error = yield* feed.subscribe(sessionId).pipe(Stream.runDrain, Effect.flip)
      assert.strictEqual(error._tag, "SessionNotFound")
    })
  )
})
