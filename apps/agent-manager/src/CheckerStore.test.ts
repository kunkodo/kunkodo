import { assert, layer } from "@effect/vitest"
import { EntryId, WorkstreamId } from "@kunkodo/protocol"
import { Effect, Option, Redacted } from "effect"
import { CheckerStore, defaultCheckerSettings, turnPoint } from "./CheckerStore.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { McpTokens } from "./McpTokens.ts"
import { SessionStore } from "./SessionStore.ts"
import { seedProject, seedSession, TestStores } from "./test/TestStores.ts"

const turn = 2
const decisionId = EntryId.make("01a28d6d-51b4-7691-9683-0000000000b1")
const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")

/** A checker for a turn of `reporting`. */
const seedChecker = Effect.fn("seedChecker")(function* (reporting: ReturnType<typeof seedSession>) {
  const ids = yield* IdGenerator
  const sessions = yield* SessionStore
  const { id: reportingSessionId, projectId, checkout } = yield* reporting
  const id = yield* ids.sessionId
  return yield* sessions.create(
    {
      id,
      projectId,
      agent: "codex",
      checkout: { type: "shared", path: checkout.path },
      config: { mode: "read-only-never-ask" }
    },
    undefined,
    { turn, reportingSessionId, workstreamId, decisionIds: [decisionId], staleIds: [] }
  )
})

const snapshot = (tree: string) => ({ tree, head: "", logCursor: 1 })

layer(TestStores, { buildPerTest: true })("CheckerStore", (it) => {
  it.effect("is off until the engineer changes it, and changes only what is given", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      assert.deepStrictEqual(yield* store.settings, defaultCheckerSettings)
      assert.deepStrictEqual(yield* store.setSettings({ enabled: true }), {
        enabled: true,
        rules: ""
      })
      assert.deepStrictEqual(
        yield* store.setSettings({ agent: "codex", model: "gpt", rules: "New dependencies" }),
        { enabled: true, agent: "codex", model: "gpt", rules: "New dependencies" }
      )
      // Null takes the agent back to the reporting session's.
      assert.deepStrictEqual(yield* store.setSettings({ agent: null }), {
        enabled: true,
        model: "gpt",
        rules: "New dependencies"
      })
      assert.deepStrictEqual(yield* store.setSettings({ enabled: false, model: null }), {
        enabled: false,
        rules: "New dependencies"
      })
      assert.deepStrictEqual(yield* store.settings, {
        enabled: false,
        rules: "New dependencies"
      })
    })
  )

  it.effect("refuses, in its transaction, a model chosen for another agent", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      yield* store.setSettings({ agent: "codex" })
      const refused = yield* store
        .setSettings({ model: "opus", expectedAgent: "claude" })
        .pipe(Effect.flip)
      assert.strictEqual(refused._tag, "CheckerAgentChanged")
      assert.deepStrictEqual(yield* store.settings, { enabled: false, agent: "codex", rules: "" })
      // Changing the agent too needs no expectation.
      assert.deepStrictEqual(
        yield* store.setSettings({ agent: "claude", model: "opus", expectedAgent: "codex" }),
        { enabled: false, agent: "claude", model: "opus", rules: "" }
      )
    })
  )

  it.effect("keeps one snapshot per session and point", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const point = turnPoint(turn)
      assert.isTrue(
        yield* store.recordSnapshot(session.id, "start", { tree: "a", head: null, logCursor: 0 })
      )
      assert.isTrue(
        yield* store.recordSnapshot(session.id, point, { tree: null, head: null, logCursor: 7 })
      )
      // Capturing a turn again keeps its first snapshot.
      assert.isFalse(
        yield* store.recordSnapshot(session.id, point, { tree: "b", head: null, logCursor: 9 })
      )
      assert.deepStrictEqual(
        yield* store.snapshot(session.id, "start"),
        Option.some({ tree: "a", head: null, logCursor: 0 })
      )
      assert.deepStrictEqual(
        yield* store.snapshot(session.id, point),
        Option.some({ tree: null, head: null, logCursor: 7 })
      )
      assert.isTrue(Option.isNone(yield* store.snapshot(session.id, turnPoint(turn + 1))))
    })
  )

  it.effect("makes a session a checker as it is created, and lists it until it is closed", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const reporting = yield* seedSession(project.id)
      const checker = yield* seedChecker(Effect.succeed(reporting))
      const marked = { turn, reportingSessionId: reporting.id, workstreamId }
      assert.deepStrictEqual(checker.checker, marked)
      assert.deepStrictEqual((yield* sessions.get(checker.id)).checker, marked)
      assert.isUndefined((yield* sessions.get(reporting.id)).checker)
      assert.deepStrictEqual(
        yield* store.run(checker.id),
        Option.some({
          ...marked,
          decisionIds: [decisionId],
          staleIds: [],
          attached: false,
          checkId: null
        })
      )
      assert.isTrue(Option.isNone(yield* store.run(reporting.id)))
      // The list of sessions says so too.
      const { sessions: listed } = yield* sessions.listChanged({ afterRevision: 0, limit: 10 })
      assert.deepStrictEqual(
        listed.map(({ session }) => session.checker),
        [undefined, marked]
      )
      // Its MCP token says that it is a checker.
      const tokens = yield* McpTokens
      const token = Redacted.value(yield* tokens.issue(checker.id))
      assert.isTrue(Option.getOrThrow(yield* tokens.callerOf(token)).checker)

      assert.deepStrictEqual(yield* store.openRuns, [checker.id])
      yield* sessions.close(checker.id)
      assert.deepStrictEqual(yield* store.openRuns, [])
    })
  )

  it.effect("keeps the first check that a checker wrote", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject()
      const checker = yield* seedChecker(seedSession(project.id))
      const first = EntryId.make("01a28d6d-51b4-7691-9683-0000000000d1")
      yield* store.markAttached(checker.id)
      assert.isTrue(Option.getOrThrow(yield* store.run(checker.id)).attached)
      yield* store.markChecked(checker.id, first)
      yield* store.markChecked(checker.id, EntryId.make("01a28d6d-51b4-7691-9683-0000000000d2"))
      assert.strictEqual(Option.getOrThrow(yield* store.run(checker.id)).checkId, first)
    })
  )

  it.effect("keeps, at the boundary, the touches of earlier boundaries of the project", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject("/repos/stale")
      const elsewhere = yield* seedProject("/repos/elsewhere")
      const writer = yield* seedSession(project.id)
      const toucher = yield* seedSession(project.id)
      const stranger = yield* seedSession(elsewhere.id)
      const other = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cd")
      assert.isFalse(yield* store.needsChanges(toucher.id, 1))

      // A boundary that evidenced decisions in two workstreams, and its files.
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 1, workstreamId })
      assert.isTrue(yield* store.needsChanges(writer.id, 1))
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 1, workstreamId: other })
      yield* store.recordTurn(writer.id, 1, snapshot("w1"), false, new Set(["a.ts", "b.ts"]))
      // Its own next turn: its decisions of turn 1 are earlier ones.
      yield* store.recordTurn(writer.id, 2, snapshot("w2"), true, new Set(["b.ts"]))
      assert.isTrue(yield* store.needsChanges(toucher.id, 1))
      assert.isFalse(yield* store.needsChanges(stranger.id, 1))

      // The checker's setting at the boundary decides the check.
      yield* store.recordTurn(toucher.id, 1, snapshot("t1"), false, new Set(["a.ts", "c.ts"]))
      yield* store.recordTurn(toucher.id, 2, snapshot("t2"), true, new Set(["b.ts"]))
      yield* store.recordTurn(toucher.id, 3, snapshot("t3"), true, new Set(["c.ts"]))
      yield* store.recordTurn(stranger.id, 1, snapshot("s1"), true, new Set(["a.ts"]))

      const from = { sourceSessionId: writer.id, sourceTurn: 1, late: false }
      assert.deepStrictEqual(yield* store.notices(toucher.id), [
        { turn: 1, workstreamId, ...from, files: ["a.ts"] },
        { turn: 1, workstreamId: other, ...from, files: ["a.ts"] },
        { turn: 2, workstreamId, ...from, files: ["b.ts"] },
        { turn: 2, workstreamId: other, ...from, files: ["b.ts"] }
      ])
      assert.deepStrictEqual(
        yield* store.touches({ sessionId: toucher.id, turn: 2, workstreamId }, 1),
        [{ turn: 2, workstreamId, ...from, files: ["b.ts"] }]
      )
      assert.deepStrictEqual(yield* store.notices(writer.id), [
        { turn: 2, workstreamId, ...from, files: ["b.ts"] },
        { turn: 2, workstreamId: other, ...from, files: ["b.ts"] }
      ])
      assert.deepStrictEqual(yield* store.notices(stranger.id), [])
      const due = []
      for (const waiting of [[], [writer.id]]) {
        const next = yield* store.nextPendingExcept(waiting)
        due.push(Option.getOrUndefined(next))
      }
      // Turn 2 of each, with the checker on, and none for turn 1, with it
      // off; a session waiting for a retry is passed over.
      assert.deepStrictEqual(
        due.map((interval) => interval?.sessionId).toSorted(),
        [writer.id, toucher.id].toSorted()
      )
      assert.deepStrictEqual(
        due.map((interval) => interval?.turn),
        [2, 2]
      )

      // Told once.
      yield* store.clearNotices(toucher.id, (yield* store.notices(toucher.id)).slice(0, 3))
      assert.deepStrictEqual(yield* store.notices(toucher.id), [
        { turn: 2, workstreamId: other, ...from, files: ["b.ts"] }
      ])
    })
  )

  it.effect("keeps a late boundary as late", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject("/repos/late")
      const writer = yield* seedSession(project.id)
      const toucher = yield* seedSession(project.id)
      yield* store.recordTurn(writer.id, 1, snapshot("w1"), false, new Set(["a.ts"]))
      // A write of turn 1 after its capture is due at turn 2.
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 1, workstreamId })
      yield* store.recordTurn(writer.id, 2, snapshot("w2"), false, new Set(["b.ts"]))
      yield* store.recordTurn(toucher.id, 1, snapshot("t1"), false, new Set(["a.ts", "b.ts"]))
      assert.deepStrictEqual(yield* store.notices(toucher.id), [
        {
          turn: 1,
          workstreamId,
          sourceSessionId: writer.id,
          sourceTurn: 2,
          late: true,
          files: ["b.ts"]
        }
      ])
    })
  )
})
