import { assert, describe, it } from "@effect/vitest"
import {
  type Entry,
  EntryId,
  InvalidConfigOption,
  SessionId,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Option } from "effect"
import { Checker } from "./Checker.ts"
import { CheckerStore } from "./CheckerStore.ts"
import { SessionManager } from "./SessionManager.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { ended, logged, newSession, testChecker, transcript } from "./test/TestManager.ts"
import { UpdateLog } from "./UpdateLog.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const claude = { type: "agent", name: "Claude" } as const

let entries = 0
const entryOf = (sessionId: SessionId, body: Entry["body"]): Entry => ({
  id: EntryId.make(`01a28d6d-51b4-7691-9683-${String(++entries).padStart(12, "0")}`),
  workstreamId,
  author: claude,
  session: { id: sessionId, turn: 1 },
  createdAt: entries,
  body
})
const decision = (sessionId: SessionId, choice: string) =>
  entryOf(sessionId, {
    type: "decision",
    choice,
    optionsRejected: "",
    rationale: "Because",
    authority: "own-call",
    needsReview: false,
    supersedes: [],
    links: []
  })

/**
 * A Coordinator whose log is `log`, as it is when it is read, and that
 * attaches every session it is asked to, noting each role.
 */
const coordinatorOf = (log: Array<Entry>, roles: Array<string>) =>
  fakeCoordinator(
    (_sessionId, _choice, _title, role) =>
      Effect.sync(() => {
        roles.push(role ?? "agent")
        return { type: "attached", workstreamId, cursor: 1 } as const
      }),
    { ListEntries: () => Effect.sync(() => ({ entries: [...log] })) } satisfies ManagerHandlers
  )

/** The checker turned on, and a session that reported. */
const reporting = Effect.gen(function* () {
  const checker = yield* Checker
  yield* checker.setSettings({ enabled: true, rules: "Show me new dependencies." })
  return yield* newSession({ title: "Build the thing" })
})

describe("The checker", () => {
  it.effect("keeps a snapshot at each report, once, and starts nothing while it is off", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const store = yield* CheckerStore
      const manager = yield* SessionManager
      const session = yield* newSession()
      const start = yield* store.snapshot(session.id, "start")
      assert.isTrue(Option.isSome(start) && start.value.tree !== null)
      const report = entryOf(session.id, { type: "report", text: "Done." })
      yield* checker.reported(session.id, report)
      const at = Option.getOrThrow(yield* store.snapshot(session.id, report.id))
      assert.strictEqual(at.logCursor, session.headCursor)
      assert.notStrictEqual(at.tree, start.pipe(Option.getOrThrow).tree)
      yield* checker.reported(session.id, report)
      assert.deepStrictEqual(Option.getOrThrow(yield* store.snapshot(session.id, report.id)), at)
      assert.strictEqual((yield* manager.list()).length, 1)
    }).pipe(Effect.provide(testChecker()))
  )

  const log: Array<Entry> = []
  const roles: Array<string> = []

  it.effect("starts a read-only checker in the reporting session's folder, with the evidence", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const updates = yield* UpdateLog
      const session = yield* reporting
      yield* updates.append(session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make("call"),
        name: "Bash",
        title: "npm install left-pad",
        status: "completed"
      })
      const earlier = entryOf(session.id, { type: "report", text: "Earlier." })
      const old = decision(session.id, "An old choice")
      const ours = decision(session.id, "Use SQLite")
      const theirs = decision(SessionId.make("01a28d6d-51b4-7691-9683-0000000000ff"), "x")
      const report = entryOf(session.id, { type: "report", text: "Done <now>." })
      log.push(old, earlier, ours, theirs, report)
      yield* checker.reported(session.id, report)

      const agent = yield* driver.nextSession
      assert.isTrue(agent.options.checker)
      assert.strictEqual(agent.options.cwd, session.checkout.path)
      assert.strictEqual(agent.options.config.mode, driver.checkerMode)
      assert.deepStrictEqual(roles, ["checker"])
      const { prompt } = yield* agent.nextTurn
      const text = prompt[0]?.type === "text" ? prompt[0].text : ""
      assert.include(text, `with the reportId ${report.id}`)
      assert.include(text, `<kunkodo-decision id="${ours.id}"`)
      assert.notInclude(text, old.id)
      assert.notInclude(text, theirs.id)
      assert.include(text, "Done &lt;now&gt;.")
      assert.include(text, "Show me new dependencies.")
      assert.include(text, "npm install left-pad")
      assert.include(text, "since its previous report")
      // No snapshot of the earlier report: it was written before this one.
      assert.include(text, "no snapshot of the folder at the previous report")

      const sessions = yield* manager.list()
      const made = sessions.find(({ id }) => id === agent.options.sessionId)
      assert.deepStrictEqual(made?.checker, {
        reportId: report.id,
        reportingSessionId: session.id,
        workstreamId
      })
      assert.strictEqual(made?.title, 'Check of "Build the thing"')
      assert.deepStrictEqual(
        Option.getOrThrow(yield* (yield* CheckerStore).run(agent.options.sessionId)).decisionIds,
        [ours.id]
      )
      // A checker reports nothing, and starts no other.
      yield* checker.reported(agent.options.sessionId, report)
      assert.strictEqual((yield* manager.list()).length, 2)

      // Nobody takes it out of the mode that keeps it from changing anything.
      const loosened = yield* manager
        .setConfig(agent.options.sessionId, "mode", "default")
        .pipe(Effect.flip)
      assert.strictEqual(loosened._tag, "InvalidConfigOption")

      // It ends its turn without a check: it says so, and is closed.
      agent.emit(ended)
      yield* logged(agent.options.sessionId, "closed")
      const said = yield* transcript(agent.options.sessionId)
      assert.include(said, "error: The checker wrote no check")
      // The same report again starts no second checker.
      yield* checker.reported(session.id, report)
      assert.strictEqual((yield* manager.list()).length, 2)
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, roles))))
  )

  it.effect("closes a checker once it has written its check, without a word", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const driver = yield* FakeDriver
      const session = yield* reporting
      const report = entryOf(session.id, { type: "report", text: "Done." })
      log.push(report)
      yield* checker.reported(session.id, report)
      const agent = yield* driver.nextSession
      yield* agent.nextTurn
      const { prompt } = agent.turns[0] ?? { prompt: [] }
      assert.include(
        prompt[0]?.type === "text" ? prompt[0].text : "",
        "The session wrote no decisions since it started."
      )
      yield* (yield* CheckerStore).markChecked(
        agent.options.sessionId,
        EntryId.make("01a28d6d-51b4-7691-9683-0000000000ee")
      )
      agent.emit(ended)
      yield* logged(agent.options.sessionId, "closed")
      assert.notInclude(
        yield* transcript(agent.options.sessionId),
        "error: The checker wrote no check"
      )
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
  )

  it.effect("runs on the agent and model of the settings", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const driver = yield* FakeDriver
      const session = yield* reporting
      yield* checker.setSettings({ agent: "claude", model: "checker-model" })
      const report = entryOf(session.id, { type: "report", text: "Done." })
      log.push(report)
      yield* checker.reported(session.id, report)
      const agent = yield* driver.nextSession
      assert.strictEqual(agent.options.config.model, "checker-model")
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
  )

  it.effect("says in the reporting session when the checker could not start", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const manager = yield* SessionManager
      const session = yield* reporting
      yield* checker.reported(session.id, entryOf(session.id, { type: "report", text: "Done." }))
      yield* logged(session.id, "error: The checker could not start")
      assert.strictEqual((yield* manager.list()).length, 1)
    }).pipe(Effect.provide(testChecker()))
  )

  it.effect("refuses an agent without a driver, and a model that the agent refuses", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const driver = yield* FakeDriver
      const unknown = yield* checker.setSettings({ agent: "gemini" }).pipe(Effect.flip)
      assert.strictEqual(unknown._tag, "AgentError")
      driver.failValidateConfig = new InvalidConfigOption({ configId: "model", value: "-x" })
      const refused = yield* checker.setSettings({ agent: "claude", model: "-x" }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, "InvalidConfigOption")
      assert.deepStrictEqual(yield* checker.settings, { enabled: false, rules: "" })
      // A model alone, for whichever agent reports, is taken as it is.
      assert.deepStrictEqual(yield* checker.setSettings({ model: "any" }), {
        enabled: false,
        model: "any",
        rules: ""
      })
    }).pipe(Effect.provide(testChecker()))
  )
})
