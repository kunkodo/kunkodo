import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  type Entry,
  EntryId,
  type EvidenceEntryInput,
  type SessionId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Layer, Option } from "effect"
import { CheckerStore } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { EvidenceLive } from "./Evidence.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { FakeSnapshots } from "./test/FakeSnapshots.ts"
import { seedProject, seedSession, storesAt, tempDataDir } from "./test/TestStores.ts"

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
