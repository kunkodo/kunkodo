import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { type Entry, type SessionId, WorkstreamId } from "@kunkodo/protocol"
import { Deferred, Effect, Layer, Option, Stream } from "effect"
import { CheckerStore, turnPoint } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { StaleLive } from "./Stale.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { fakeSnapshots } from "./test/FakeSnapshots.ts"
import { approvedDecision, reviewOf, scanned, workstreamOf } from "./test/StaleEntries.ts"
import { seedProject, seedSession, storesAt, tempDataDir } from "./test/TestStores.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000005cc")

/** A Coordinator with the session in the workstream, whose log is `entries`, counting reads. */
const coordinatorWith = (entries: Array<Entry>, reads: Array<string>, inWorkstream = true) =>
  fakeCoordinator(undefined, {
    FindSessionWorkstream: () =>
      Effect.sync(() => {
        reads.push("FindSessionWorkstream")
        return { workstream: inWorkstream ? workstreamOf(workstreamId) : null }
      }),
    ListEntries: () =>
      Effect.sync(() => {
        reads.push("ListEntries")
        return { entries: [...entries] }
      })
  })

const withWorker = (
  dataDir: string,
  coordinator: Layer.Layer<CoordinatorConnection>,
  changed: ReadonlyArray<string>
) =>
  StaleLive.pipe(
    Layer.provide(Layer.merge(coordinator, fakeSnapshots(changed))),
    Layer.provideMerge(storesAt(dataDir))
  )

let projects = 0

/** A session on a new project, with a snapshot at its start. */
const boundary = () =>
  Effect.gen(function* () {
    const store = yield* CheckerStore
    const project = (yield* seedProject(`/repos/${++projects}`)).id
    const session = yield* seedSession(project)
    yield* store.recordSnapshot(session.id, "start", { tree: "start", head: "", logCursor: 0 })
    return session
  })

const endTurn = (sessionId: SessionId, turn: number, check = false) =>
  Effect.gen(function* () {
    const store = yield* CheckerStore
    yield* store.recordTurn(
      sessionId,
      turn,
      { tree: `tree ${turn}`, head: "", logCursor: turn * 10 },
      check
    )
  })

describe("The stale scan", () => {
  it.effect("keeps a notice, and with the checker on a check due, for a touched decision", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const entries: Array<Entry> = []
      const reads: Array<string> = []
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        yield* store.setSettings({ enabled: true })
        const session = yield* boundary()
        const touched = approvedDecision(workstreamId, session.projectId, "Use SQLite", [
          "src/db.ts"
        ])
        const elsewhere = approvedDecision(workstreamId, session.projectId, "Name it", [
          "readme.md"
        ])
        const declared = approvedDecision(workstreamId, session.projectId, "Not yet", ["src/db.ts"])
        entries.push(
          ...Object.values(touched),
          ...Object.values(elsewhere),
          declared.decision,
          declared.evidence
        )
        yield* endTurn(session.id, 1)
        yield* scanned

        const notices = yield* store.notices(session.id)
        assert.deepStrictEqual(notices, [
          {
            turn: 1,
            workstreamId,
            notice: {
              workstreamId,
              turn: 1,
              decisions: [
                {
                  decisionId: touched.decision.id,
                  choice: "Use SQLite",
                  files: ["src/db.ts"],
                  moreFiles: 0
                }
              ]
            }
          }
        ])
        const interval = { sessionId: session.id, turn: 1, workstreamId }
        assert.deepStrictEqual(yield* store.touches(interval, 0), [
          { decisionId: touched.decision.id, files: ["src/db.ts"] }
        ])
        assert.deepStrictEqual(yield* store.nextPending, Option.some(interval))
        assert.deepStrictEqual(reads, ["FindSessionWorkstream", "ListEntries"])

        // Given once: a prompt that carried it drops it.
        yield* store.clearNotices(session.id, notices)
        assert.deepStrictEqual(yield* store.notices(session.id), [])
      }).pipe(
        Effect.provide(withWorker(dataDir, coordinatorWith(entries, reads), ["src/db.ts", "x.ts"]))
      )
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps a notice and no check with the checker off", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const entries: Array<Entry> = []
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const session = yield* boundary()
        entries.push(
          ...Object.values(approvedDecision(workstreamId, session.projectId, "A", ["a.ts"]))
        )
        yield* endTurn(session.id, 1)
        yield* scanned
        assert.strictEqual((yield* store.notices(session.id)).length, 1)
        assert.deepStrictEqual(
          yield* store.touches({ sessionId: session.id, turn: 1, workstreamId }, 0),
          []
        )
        assert.isTrue(Option.isNone(yield* store.nextPending))
      }).pipe(Effect.provide(withWorker(dataDir, coordinatorWith(entries, []), ["a.ts"])))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("asks the Coordinator nothing for a turn that changed no file", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const reads: Array<string> = []
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const session = yield* boundary()
        yield* endTurn(session.id, 1)
        yield* scanned
        assert.deepStrictEqual(reads, [])
        assert.deepStrictEqual(yield* store.notices(session.id), [])
      }).pipe(Effect.provide(withWorker(dataDir, coordinatorWith([], reads), [])))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect(
    "finds nothing for a session in no workstream, or a decision a person reviewed since",
    () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        const entries: Array<Entry> = []
        const reads: Array<string> = []
        yield* Effect.gen(function* () {
          const store = yield* CheckerStore
          const session = yield* boundary()
          yield* endTurn(session.id, 1)
          yield* scanned
          assert.deepStrictEqual(reads, ["FindSessionWorkstream"])
          assert.deepStrictEqual(yield* store.notices(session.id), [])
        }).pipe(
          Effect.provide(withWorker(dataDir, coordinatorWith(entries, reads, false), ["a.ts"]))
        )

        yield* Effect.gen(function* () {
          const store = yield* CheckerStore
          const session = yield* boundary()
          const disputed = approvedDecision(workstreamId, session.projectId, "A", ["a.ts"])
          entries.push(
            ...Object.values(disputed),
            reviewOf(workstreamId, disputed.decision, "dispute")
          )
          yield* endTurn(session.id, 1)
          yield* scanned
          assert.deepStrictEqual(yield* store.notices(session.id), [])
        }).pipe(Effect.provide(withWorker(dataDir, coordinatorWith(entries, []), ["a.ts"])))
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("holds the turn's check until its scan, and keeps the scan over a restart", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const entries: Array<Entry> = []
      const asked = yield* Deferred.make<void>()
      const unavailable = Layer.succeed(
        CoordinatorConnection,
        CoordinatorConnection.of({
          start: () => Effect.die("not used"),
          events: () => Stream.never,
          manager: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Effect.fail(new CoordinatorConnectionError({ step: "listener" })))
            )
        })
      )
      const session = yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        yield* store.setSettings({ enabled: true })
        const created = yield* boundary()
        entries.push(
          ...Object.values(approvedDecision(workstreamId, created.projectId, "A", ["a.ts"]))
        )
        // A decision of the turn makes it due for a check, which waits.
        yield* store.recordDecisionWrite({ sessionId: created.id, turn: 1, workstreamId })
        yield* endTurn(created.id, 1, true)
        yield* Deferred.await(asked)
        assert.isTrue(Option.isSome(yield* store.nextScan))
        assert.isTrue(Option.isNone(yield* store.nextPending))
        return created
      }).pipe(Effect.provide(withWorker(dataDir, unavailable, ["a.ts"])))

      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        yield* scanned
        assert.strictEqual((yield* store.notices(session.id)).length, 1)
        assert.deepStrictEqual(
          yield* store.nextPending,
          Option.some({ sessionId: session.id, turn: 1, workstreamId })
        )
        assert.strictEqual(
          (yield* store.touches({ sessionId: session.id, turn: 1, workstreamId }, 0)).length,
          1
        )
        assert.isTrue(Option.isSome(yield* store.snapshot(session.id, turnPoint(1))))
      }).pipe(Effect.provide(withWorker(dataDir, coordinatorWith(entries, []), ["a.ts"])))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("drops the scan on a machine with no Coordinator", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const none = Layer.succeed(
        CoordinatorConnection,
        CoordinatorConnection.of({
          start: () => Effect.die("not used"),
          events: () => Stream.never,
          manager: () => Effect.fail(new CoordinatorConnectionError({ step: "token" }))
        })
      )
      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const session = yield* boundary()
        yield* endTurn(session.id, 1)
        yield* scanned
        assert.deepStrictEqual(yield* store.notices(session.id), [])
      }).pipe(Effect.provide(withWorker(dataDir, none, ["a.ts"])))
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
