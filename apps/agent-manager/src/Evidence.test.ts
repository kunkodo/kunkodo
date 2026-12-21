import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  type Entry,
  EntryId,
  type EvidenceEntryInput,
  InvalidDecisionReference,
  maxListLength,
  SessionNotAttached,
  StoreError,
  type SessionId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Clock, Deferred, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { CheckerStore } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { EvidenceLive } from "./Evidence.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { FakeSnapshots } from "./test/FakeSnapshots.ts"
import { seedProject, seedSession, storesAt, tempDataDir, TestStores } from "./test/TestStores.ts"

/** How many times `id` is in `ids`. */
const timesIn = (ids: ReadonlyArray<SessionId>, id: SessionId) =>
  ids.filter((one) => one === id).length

const workstreamId = WorkstreamId.make("01a29999-ba48-73a4-a31e-00b154acfdc9")

const decision = (id: SessionId, turn: number, count: number): Entry => ({
  id: EntryId.make(`01a29999-ba48-73a4-a31e-${String(count).padStart(12, "0")}`),
  workstreamId,
  session: { id, turn },
  author: { type: "agent", name: "Claude" },
  createdAt: count,
  body: {
    type: "decision",
    choice: `Decision ${count}`,
    optionsRejected: "",
    rationale: "",
    authority: "own-call",
    needsReview: false,
    supersedes: [],
    links: []
  }
})

it.effect("replays an unconfirmed write after restart before sending later evidence", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const entries: Entry[] = []
    const first = yield* Deferred.make<void>()
    const last = yield* Deferred.make<void>()
    const sent: Array<{ key: string; entry: EvidenceEntryInput }> = []
    const coordinator = fakeCoordinator(undefined, {
      ListEntries: () => Effect.sync(() => ({ entries: [...entries] })),
      WriteSessionEvidence: ({ idempotencyKey: key, entry, session }) =>
        Effect.gen(function* () {
          sent.push({ key, entry })
          const already = entries.find(
            ({ body }) => body.type === "evidence" && body.turn.turn === session.turn
          )
          if (already !== undefined) return { entry: already, cursor: 1 }
          const written = {
            ...decision(session.id, session.turn, entries.length + 100),
            body: entry
          }
          entries.push(written)
          if (session.turn === 2) yield* Deferred.succeed(last, undefined)
          return { entry: written, cursor: 1 }
        })
    })
    const unconfirmed = Layer.effect(
      CoordinatorConnection,
      Effect.map(CoordinatorConnection, (service) => ({
        ...service,
        manager: (use) =>
          service.manager(use).pipe(
            Effect.flatMap((result) => {
              if (sent.length === 0) return Effect.succeed(result)
              return Deferred.succeed(first, undefined).pipe(
                Effect.andThen(Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" })))
              )
            })
          )
      }))
    ).pipe(Layer.provide(coordinator))
    const worker = (connection: typeof coordinator) =>
      EvidenceLive.pipe(
        Layer.provide(Layer.merge(connection, FakeSnapshots)),
        Layer.provideMerge(storesAt(dataDir))
      )

    yield* Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      entries.push(decision(session.id, 1, 1))
      yield* store.recordDecisionWrite({ sessionId: session.id, turn: 1, workstreamId })
      assert.isTrue(Option.isNone(yield* store.nextEvidence))
      yield* store.recordTurn(session.id, 1, { tree: "first", head: "", logCursor: 7 }, false)
      yield* Deferred.await(first)
      // This call arrives after the first boundary and its evidence.
      yield* store.recordDecisionWrite({ sessionId: session.id, turn: 1, workstreamId })
      entries.push(decision(session.id, 1, 2))
      yield* store.recordTurn(session.id, 2, { tree: "second", head: "", logCursor: 15 }, false)
    }).pipe(Effect.provide(worker(unconfirmed)))

    yield* Deferred.await(last).pipe(Effect.provide(worker(coordinator)))
    assert.strictEqual(sent.length, 3)
    assert.deepStrictEqual(sent[0], sent[1])
    const [original, , late] = entries
    assert(original?.body.type === "decision")
    assert(late?.body.type === "decision")
    assert.deepInclude(sent[0]?.entry, { decisions: [original.id], cut: true, diff: "" })
    assert.deepInclude(sent[2]?.entry, {
      decisions: [],
      lateDecisions: [late.id],
      cut: false
    })
    assert.notStrictEqual(sent[1]?.key, sent[2]?.key)
    assert.deepStrictEqual(
      entries.filter(({ body }) => body.type === "evidence").map(({ session }) => session?.turn),
      [1, 2]
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

const worker = (coordinator: ReturnType<typeof fakeCoordinator>) =>
  EvidenceLive.pipe(
    Layer.provide(Layer.merge(coordinator, FakeSnapshots)),
    Layer.provideMerge(TestStores)
  )

const capture = (store: typeof CheckerStore.Service, sessionId: SessionId, turn: number) =>
  store
    .recordDecisionWrite({ sessionId, turn, workstreamId })
    .pipe(
      Effect.andThen(
        store.recordTurn(
          sessionId,
          turn,
          { tree: `tree ${turn}`, head: "", logCursor: turn },
          false
        )
      )
    )

it.effect("clears a refused write and moves on to the next turn", () =>
  Effect.gen(function* () {
    const written = yield* Deferred.make<void>()
    const entries: Entry[] = []
    const turns: number[] = []
    const coordinator = fakeCoordinator(undefined, {
      ListEntries: () => Effect.succeed({ entries }),
      WriteSessionEvidence: ({ entry, session }) =>
        Effect.gen(function* () {
          turns.push(session.turn)
          if (session.turn === 1) return yield* new SessionNotAttached({ sessionId: session.id })
          yield* Deferred.succeed(written, undefined)
          return { entry: { ...decision(session.id, session.turn, 100), body: entry }, cursor: 1 }
        })
    })
    yield* Effect.gen(function* () {
      const store = yield* CheckerStore
      const session = yield* seedSession((yield* seedProject()).id)
      entries.push(decision(session.id, 1, 1), decision(session.id, 2, 2))
      yield* capture(store, session.id, 1)
      yield* capture(store, session.id, 2)
      yield* Deferred.await(written)
      assert.deepStrictEqual(turns, [1, 2])
    }).pipe(Effect.provide(worker(coordinator)))
  })
)

it.effect("rebuilds an unlisted decision once under the original idempotency key", () =>
  Effect.gen(function* () {
    const written = yield* Deferred.make<void>()
    const entries: Entry[] = []
    const bodies: EvidenceEntryInput[] = []
    const keys: string[] = []
    const coordinator = fakeCoordinator(undefined, {
      ListEntries: () => Effect.succeed({ entries }),
      WriteSessionEvidence: ({ entry, session, idempotencyKey }) =>
        Effect.gen(function* () {
          bodies.push(entry)
          keys.push(idempotencyKey)
          if (bodies.length === 1) {
            const extra = decision(session.id, 1, 2)
            entries.push(extra)
            return yield* new InvalidDecisionReference({ entryId: extra.id, problem: "unlisted" })
          }
          yield* Deferred.succeed(written, undefined)
          return { entry: { ...decision(session.id, 1, 100), body: entry }, cursor: 1 }
        })
    })
    yield* Effect.gen(function* () {
      const store = yield* CheckerStore
      const session = yield* seedSession((yield* seedProject()).id)
      const original = decision(session.id, 1, 1)
      entries.push(original)
      yield* capture(store, session.id, 1)
      yield* Deferred.await(written)
      assert.deepStrictEqual(
        bodies.map(({ decisions }) => decisions),
        [[original.id], entries.map(({ id }) => id)]
      )
      assert.lengthOf(keys, 2)
      assert.strictEqual(keys[0], keys[1])
    }).pipe(Effect.provide(worker(coordinator)))
  })
)

it.effect("clears a second reference refusal so a later session can write", () =>
  Effect.gen(function* () {
    const written = yield* Deferred.make<void>()
    const entries: Entry[] = []
    const turns: number[] = []
    const coordinator = fakeCoordinator(undefined, {
      ListEntries: () => Effect.succeed({ entries }),
      WriteSessionEvidence: ({ entry, session }) =>
        Effect.gen(function* () {
          turns.push(session.turn)
          if (session.turn === 1)
            return yield* new InvalidDecisionReference({
              entryId: entry.decisions[0]!,
              problem: "already_evidenced"
            })
          yield* Deferred.succeed(written, undefined)
          return { entry: { ...decision(session.id, session.turn, 100), body: entry }, cursor: 1 }
        })
    })
    yield* Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject()
      const first = yield* seedSession(project.id)
      const second = yield* seedSession(project.id)
      entries.push(decision(first.id, 1, 1), decision(second.id, 2, 2))
      yield* capture(store, first.id, 1)
      yield* capture(store, second.id, 2)
      yield* Deferred.await(written)
      assert.deepStrictEqual(turns, [1, 1, 2])
    }).pipe(Effect.provide(worker(coordinator)))
  })
)

it.effect(
  "writes this turn's decisions even when earlier uncovered decisions exceed the late limit",
  () =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>()
      const entries: Entry[] = []
      const bodies: EvidenceEntryInput[] = []
      const coordinator = fakeCoordinator(undefined, {
        ListEntries: () => Effect.succeed({ entries }),
        WriteSessionEvidence: ({ entry, session }) =>
          Effect.gen(function* () {
            bodies.push(entry)
            if (session.turn === 2) yield* Deferred.succeed(written, undefined)
            return { entry: { ...decision(session.id, session.turn, 500), body: entry }, cursor: 1 }
          })
      })
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const session = yield* seedSession((yield* seedProject()).id)
        const earlier = Array.from({ length: maxListLength + 1 }, (_, index) =>
          decision(session.id, 1, index + 1)
        )
        const own = decision(session.id, 2, 300)
        entries.push(...earlier, own)
        yield* capture(store, session.id, 1)
        yield* store.recordDecisionWrite({ sessionId: session.id, turn: 1, workstreamId })
        yield* capture(store, session.id, 2)
        yield* Deferred.await(written)
        assert.lengthOf(bodies, 1)
        assert.deepInclude(bodies[0], {
          cut: true,
          decisions: [own.id],
          lateDecisions: earlier.slice(0, maxListLength).map(({ id }) => id)
        })
      }).pipe(Effect.provide(worker(coordinator)))
    })
)

it.effect(
  "backs off while the Coordinator is away and writes pending turns in order on return",
  () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<void>()
      const written = yield* Deferred.make<void>()
      const entries: Entry[] = []
      const attempts: number[] = []
      const turns: number[] = []
      const coordinator = fakeCoordinator(undefined, {
        ListEntries: () => Effect.succeed({ entries }),
        WriteSessionEvidence: ({ entry, session }) =>
          Effect.gen(function* () {
            turns.push(session.turn)
            if (session.turn === 2) yield* Deferred.succeed(written, undefined)
            return {
              entry: { ...decision(session.id, session.turn, 100 + session.turn), body: entry },
              cursor: 1
            }
          })
      })
      const away = Layer.effect(
        CoordinatorConnection,
        Effect.map(CoordinatorConnection, (service) => ({
          ...service,
          manager: (use) =>
            Effect.gen(function* () {
              attempts.push(yield* Clock.currentTimeMillis)
              if (attempts.length <= 3) {
                yield* Deferred.succeed(first, undefined)
                return yield* new CoordinatorConnectionError({ step: "listener" })
              }
              return yield* service.manager(use)
            })
        }))
      ).pipe(Layer.provide(coordinator))
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const session = yield* seedSession((yield* seedProject()).id)
        entries.push(decision(session.id, 1, 1), decision(session.id, 2, 2))
        yield* capture(store, session.id, 1)
        yield* capture(store, session.id, 2)
        yield* Deferred.await(first)
        yield* TestClock.adjust("6 seconds")
        assert.deepStrictEqual(attempts, [0, 1000, 3000])
        assert.deepStrictEqual(turns, [])
        yield* TestClock.adjust("1 second")
        yield* Deferred.await(written)
        assert.deepStrictEqual(attempts.slice(3), [7000, 7000, 7000, 7000])
        assert.deepStrictEqual(turns, [1, 2])
      }).pipe(Effect.provide(worker(away)))
    })
)

it.effect(
  "retries each failing session after its own wait, while others' evidence is written",
  () =>
    Effect.gen(function* () {
      const written = yield* Deferred.make<void>()
      const entries: Entry[] = []
      const failing = new Set<SessionId>()
      const sent: SessionId[] = []
      const coordinator = fakeCoordinator(undefined, {
        ListEntries: () => Effect.sync(() => ({ entries: [...entries] })),
        WriteSessionEvidence: ({ entry, session }) =>
          Effect.gen(function* () {
            sent.push(session.id)
            if (failing.has(session.id))
              return yield* new StoreError({ message: "The log cannot be written" })
            yield* Deferred.succeed(written, undefined)
            return { entry: { ...decision(session.id, session.turn, 100), body: entry }, cursor: 1 }
          })
      })
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const project = yield* seedProject()
        const [first, second, healthy] = [
          yield* seedSession(project.id),
          yield* seedSession(project.id),
          yield* seedSession(project.id)
        ]
        failing.add(first.id).add(second.id)
        for (const [index, { id }] of [first, second, healthy].entries()) {
          entries.push(decision(id, 1, index + 1))
          yield* capture(store, id, 1)
        }
        // The failing ones are due first, and fail; the healthy one is written.
        yield* Deferred.await(written)
        assert.deepStrictEqual(
          [timesIn(sent, first.id), timesIn(sent, second.id), timesIn(sent, healthy.id)],
          [1, 1, 1]
        )
        yield* TestClock.adjust("1 second")
        yield* Effect.forEach(Array.from({ length: 200 }), () => Effect.yieldNow, { discard: true })
        assert.deepStrictEqual([timesIn(sent, first.id), timesIn(sent, second.id)], [2, 2])
      }).pipe(Effect.provide(worker(coordinator)))
    })
)
