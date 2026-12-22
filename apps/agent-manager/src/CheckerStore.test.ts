import { assert, layer } from "@effect/vitest"
import { EntryId, WorkstreamId } from "@kunkodo/protocol"
import { Effect, Option, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import {
  CheckerStore,
  defaultCheckerSettings,
  touchesStatement,
  dueOfSourceStatement,
  turnPoint
} from "./CheckerStore.ts"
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
    { turn, reportingSessionId, workstreamId, decisionIds: [decisionId], staleIds: [], touches: [] }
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

      // A boundary that evidenced decisions in two workstreams, and its files.
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 1, workstreamId })
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 1, workstreamId: other })
      yield* store.recordTurn(writer.id, 1, snapshot("w1"), false, new Set(["a.ts", "b.ts"]))
      // Its own next turn: its decisions of turn 1 are earlier ones.
      yield* store.recordTurn(writer.id, 2, snapshot("w2"), true, new Set(["b.ts"]))

      // The checker's setting at the boundary decides the check.
      yield* store.recordTurn(toucher.id, 1, snapshot("t1"), false, new Set(["a.ts", "c.ts"]))
      yield* store.recordTurn(toucher.id, 2, snapshot("t2"), true, new Set(["b.ts"]))
      yield* store.recordTurn(toucher.id, 3, snapshot("t3"), true, new Set(["c.ts"]))
      yield* store.recordTurn(stranger.id, 1, snapshot("s1"), true, new Set(["a.ts"]))

      // The evidence of the touched boundary is not written yet.
      const from = { sourceSessionId: writer.id, sourceTurn: 1, pending: true }
      assert.deepStrictEqual(yield* store.notices(toucher.id), [
        { turn: 1, workstreamId, ...from, files: ["a.ts"] },
        { turn: 1, workstreamId: other, ...from, files: ["a.ts"] },
        { turn: 2, workstreamId, ...from, files: ["b.ts"] },
        { turn: 2, workstreamId: other, ...from, files: ["b.ts"] }
      ])
      assert.deepStrictEqual(yield* store.notices(stranger.id), [])
      // Its checks wait for that evidence.
      assert.deepStrictEqual(yield* store.duePending, [])

      yield* store.clearEvidence({ sessionId: writer.id, turn: 1, workstreamId })
      yield* store.clearEvidence({ sessionId: writer.id, turn: 1, workstreamId: other })
      const written = { ...from, pending: false }
      // Turn 1 touched with the checker off: told in the notice, and given
      // to no later check.
      assert.deepStrictEqual(
        yield* store.touches({ sessionId: toucher.id, turn: 2, workstreamId }),
        [{ turn: 2, workstreamId, ...written, files: ["b.ts"] }]
      )
      // Turn 2 of each, with the checker on, one per session, and only of
      // touches; none for turn 1, with it off.
      assert.deepStrictEqual(
        (yield* store.duePending).toSorted((a, b) => (a.sessionId < b.sessionId ? -1 : 1)),
        [
          { sessionId: writer.id, turn: 2, workstreamId, own: false },
          { sessionId: toucher.id, turn: 2, workstreamId, own: false }
        ]
      )

      // Told once.
      yield* store.clearNotices(toucher.id, (yield* store.notices(toucher.id)).slice(0, 3))
      assert.deepStrictEqual(yield* store.notices(toucher.id), [
        { turn: 2, workstreamId: other, ...written, files: ["b.ts"] }
      ])
    })
  )

  it.effect("marks a check due for the turn's own decisions as its own", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject("/repos/own")
      const writer = yield* seedSession(project.id)
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 1, workstreamId })
      yield* store.recordTurn(writer.id, 1, snapshot("w1"), true, new Set(["a.ts"]))
      yield* store.recordDecisionWrite({ sessionId: writer.id, turn: 2, workstreamId })
      // Its own decision of turn 2, and a touch of turn 1's boundary.
      yield* store.recordTurn(writer.id, 2, snapshot("w2"), true, new Set(["a.ts"]))
      yield* store.clearEvidence({ sessionId: writer.id, turn: 1, workstreamId })
      yield* store.clearPending({ sessionId: writer.id, turn: 1, workstreamId })
      assert.deepStrictEqual(yield* store.duePending, [
        { sessionId: writer.id, turn: 2, workstreamId, own: true }
      ])
    })
  )

  it.effect("drives the overlap from the changed paths, through the path index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const plan = yield* sql<{ readonly parent: number; readonly detail: string }>`
        EXPLAIN QUERY PLAN ${touchesStatement(sql, {
          sessionId: "session",
          turn: 1,
          changed: "[]",
          checkDue: 1
        })}
      `
      // Each changed path, then its boundary files by the path index, then
      // their boundaries by key: never every boundary of the project.
      const steps = plan.filter(({ parent }) => parent === 0).map(({ detail }) => detail)
      assert.match(steps[0] ?? "", /^SCAN c\b/)
      assert.match(
        steps[1] ?? "",
        /^SEARCH f USING (COVERING )?INDEX decision_boundary_files_path \(path=\?\)/
      )
      assert.match(steps[2] ?? "", /^SEARCH b USING .*session_id=\? AND turn=\?/)
    })
  )

  it.effect("finds a boundary's touches by their source, through its index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN ${dueOfSourceStatement(sql, {
          sessionId: "session",
          turn: 1,
          workstreamId
        })}
      `
      const details = plan.map(({ detail }) => detail)
      assert.isTrue(
        details.some((detail) =>
          detail.startsWith(
            "SEARCH t USING INDEX stale_touches_source (source_session_id=? AND source_turn=? AND workstream_id=?)"
          )
        ),
        details.join("\n")
      )
      assert.isFalse(
        details.some((detail) => /^SCAN t\b/.test(detail)),
        details.join("\n")
      )
    })
  )

  it.effect("finds the touches among many boundaries", () =>
    Effect.gen(function* () {
      const store = yield* CheckerStore
      const project = yield* seedProject("/repos/large")
      const writer = yield* seedSession(project.id)
      const toucher = yield* seedSession(project.id)
      for (let at = 1; at <= 200; at++) {
        yield* store.recordDecisionWrite({ sessionId: writer.id, turn: at, workstreamId })
        const files = Array.from({ length: 20 }, (_, index) => `src/${at}/${index}.ts`)
        yield* store.recordTurn(writer.id, at, snapshot(`w${at}`), false, new Set(files))
      }
      const changed = new Set(Array.from({ length: 4998 }, (_, index) => `other/${index}.ts`))
      changed.add("src/7/3.ts").add("src/150/0.ts")
      yield* store.recordTurn(toucher.id, 1, snapshot("t1"), false, changed)
      assert.deepStrictEqual(
        (yield* store.notices(toucher.id)).map(({ sourceTurn, files }) => ({ sourceTurn, files })),
        [
          { sourceTurn: 7, files: ["src/7/3.ts"] },
          { sourceTurn: 150, files: ["src/150/0.ts"] }
        ]
      )
    })
  )
})
