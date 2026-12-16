import { assert, layer } from "@effect/vitest"
import {
  MessageId,
  type SessionId,
  type SessionListUpdate,
  type SessionUpdateEnvelope
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Layer, References, Stream } from "effect"
import { Statement } from "effect/sql"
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

/** An update of the list in a word or two. */
const listed = (update: SessionListUpdate) =>
  update.type === "session"
    ? `${update.revision} ${update.session.title ?? "untitled"}`
    : update.type === "caught_up"
      ? `caught up at ${update.cursor.revision}${update.snapshot ? ", with all" : ""}`
      : update.type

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

  // ── The list of sessions ──────────────────────────────────────────────────

  /** A change that a list shows, and the wake that follows every write. */
  const rename = Effect.fnUntraced(function* (sessionId: SessionId, title: string) {
    const sessions = yield* SessionStore
    const feed = yield* UpdateFeed
    yield* sessions.setTitle(sessionId, title)
    yield* feed.wake(sessionId)
  })

  it.effect("sends every session, says that it has caught up, and then each change", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const one = yield* seedSession(project.id, { title: "One" })
      const two = yield* seedSession(project.id, { title: "Two" })
      yield* rename(one.id, "One again")

      const reached = yield* Deferred.make<void>()
      const watching = yield* feed.subscribeList().pipe(
        Stream.tap((update) =>
          update.type === "caught_up" ? Deferred.succeed(reached, undefined) : Effect.void
        ),
        Stream.take(6),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.await(reached)
      yield* quiet
      assert.isUndefined(watching.pollUnsafe())

      // Later ones: a new session, a change to an old one, and one closed.
      const three = yield* seedSession(project.id, { title: "Three" })
      yield* feed.wake(three.id)
      yield* rename(two.id, "Two again")
      yield* sessions.close(one.id)
      yield* feed.wake(one.id)

      const updates = yield* Fiber.join(watching)
      assert.deepStrictEqual(updates.map(listed), [
        "2 Two",
        "3 One again",
        "caught up at 3, with all",
        "4 Three",
        "5 Two again",
        "6 One again"
      ])
      const last = updates.at(-1)
      assert(last?.type === "session")
      // The session as it is, not what changed about it.
      assert.deepStrictEqual(last.session, {
        ...(yield* sessions.get(one.id)),
        pendingPermissions: 0,
        pendingQuestions: 0
      })
      assert.isDefined(last.session.closedAt)
    })
  )

  it.effect("goes on from a cursor of this database, and starts again from any other", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const first = yield* seedSession(project.id, { title: "a" })
      yield* seedSession(project.id, { title: "b" })
      yield* seedSession(project.id, { title: "c" })
      const storeId = yield* sessions.storeId
      const until = (after: Parameters<typeof feed.subscribeList>[0]) =>
        feed.subscribeList(after).pipe(
          Stream.takeUntil((update) => update.type === "caught_up"),
          Stream.runCollect,
          Effect.map((updates) => updates.map(listed))
        )

      assert.deepStrictEqual(yield* until({ storeId, revision: 1 }), [
        "2 b",
        "3 c",
        "caught up at 3"
      ])
      assert.deepStrictEqual(yield* until({ storeId, revision: 3 }), ["caught up at 3"])
      // A session that changed several times since comes once, as it is.
      yield* rename(first.id, "a2")
      yield* rename(first.id, "a3")
      assert.deepStrictEqual(yield* until({ storeId, revision: 3 }), ["5 a3", "caught up at 5"])

      const everything = ["2 b", "3 c", "5 a3", "caught up at 5, with all"]
      assert.deepStrictEqual(yield* until(undefined), everything)
      assert.deepStrictEqual(
        yield* until({ storeId, revision: 0 }),
        everything.with(3, "caught up at 5")
      )
      // Another database, and this one before it lost what the client saw.
      assert.deepStrictEqual(yield* until({ storeId: "another", revision: 4 }), everything)
      assert.deepStrictEqual(yield* until({ storeId, revision: 6 }), everything)
    })
  )

  it.effect("reads more sessions than it holds at once, and catches up once", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const project = yield* seedProject()
      // Exactly two pages, which only a third look can tell from more.
      const count = 200
      yield* Effect.forEach(Array.from({ length: count }), () => seedSession(project.id), {
        discard: true
      })
      const live = yield* feed
        .subscribeList()
        .pipe(
          Stream.take(count + 2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true })
        )
      yield* quiet
      assert.isUndefined(live.pollUnsafe())
      const another = yield* seedSession(project.id)
      yield* feed.wake(another.id)

      const updates = yield* Fiber.join(live)
      assert.deepStrictEqual(
        updates.flatMap((update) => (update.type === "session" ? [update.revision] : [])),
        from(0, count + 1)
      )
      assert.deepStrictEqual(
        updates.flatMap((update, index) => (update.type === "caught_up" ? [index] : [])),
        [count]
      )
    })
  )

  it.effect("catches up, however fast the sessions go on changing meanwhile", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const project = yield* seedProject()
      const count = 250
      yield* Effect.forEach(Array.from({ length: count }), () => seedSession(project.id), {
        discard: true
      })

      // Every session that the subscriber is sent changes again at once, so
      // there are always as many ahead of it as there were at the start.
      let renames = 0
      const updates = yield* feed.subscribeList().pipe(
        Stream.tap((update) =>
          update.type === "session" ? rename(update.session.id, `Again ${renames++}`) : Effect.void
        ),
        Stream.take(count * 4),
        Stream.takeUntil((update) => update.type === "caught_up"),
        Stream.runCollect
      )

      const end = updates.at(-1)
      assert(end?.type === "caught_up", "it never caught up")
      // With everything that there was when it began, and not much more.
      const sent = updates.flatMap((update) => (update.type === "session" ? [update] : []))
      assert.isAtLeast(sent.filter(({ revision }) => revision <= count).length, 100)
      assert.isAtLeast(sent.at(-1)?.revision ?? 0, count)
      assert.isAtMost(sent.length, count + 100)
      assert.strictEqual(end.cursor.revision, sent.at(-1)?.revision)
      // What changed meanwhile follows, from the cursor.
      const [next] = yield* feed.subscribeList(end.cursor).pipe(Stream.take(1), Stream.runCollect)
      assert(next?.type === "session")
      assert.strictEqual(next.revision, end.cursor.revision + 1)
    })
  )

  // Most writes are streamed output, which no list shows.
  it.effect("looks at the list only when it has changed, however much is written", () =>
    Effect.gen(function* () {
      const feed = yield* UpdateFeed
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      let looks = 0
      const counting: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          if (statement.compile()[0].includes("WHERE revision >")) looks++
          return statement
        })
      const live = yield* feed
        .subscribeList()
        .pipe(
          Stream.take(4),
          Stream.runCollect,
          Effect.provideService(Statement.CurrentTransformer, counting),
          Effect.forkChild({ startImmediately: true })
        )
      // A look that finds something is followed by one that finds nothing.
      yield* rename(id, "Named")
      yield* quiet
      assert.strictEqual(looks, 4)

      yield* append(id, 50)
      yield* quiet
      assert.strictEqual(looks, 4)

      yield* rename(id, "Named again")
      assert.deepStrictEqual((yield* Fiber.join(live)).map(listed), [
        "1 untitled",
        "caught up at 1, with all",
        "2 Named",
        "3 Named again"
      ])
      assert.strictEqual(looks, 5)
    })
  )

  it.effect(
    "misses no change to the list that comes just as it runs out of them",
    () =>
      Effect.gen(function* () {
        const feed = yield* UpdateFeed
        const sessions = yield* SessionStore
        const project = yield* seedProject()
        const { id } = yield* seedSession(project.id)
        const storeId = yield* sessions.storeId

        // One change and no other to wake it later, at every step of a
        // subscriber's look at the list.
        for (let steps = 0; steps < 150; steps++) {
          const revision = yield* sessions.listRevision
          const live = yield* feed.subscribeList({ storeId, revision }).pipe(
            Stream.filter((update) => update.type === "session"),
            Stream.take(1),
            Stream.runCollect,
            Effect.provideService(References.MaxOpsBeforeYield, 1),
            Effect.forkChild({ startImmediately: true })
          )
          yield* Effect.forEach(Array.from({ length: steps }), () => Effect.yieldNow)
          yield* rename(id, `Name ${steps}`)
          assert.deepStrictEqual((yield* Fiber.join(live)).map(listed), [
            `${revision + 1} Name ${steps}`
          ])
        }
      }),
    30_000
  )
})
