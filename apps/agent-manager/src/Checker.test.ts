import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  AgentError,
  type Entry,
  EntryId,
  CheckerAgentChanged,
  InvalidConfigOption,
  SessionId,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Option } from "effect"
import { Checker } from "./Checker.ts"
import { CheckerStore, turnPoint } from "./CheckerStore.ts"
import { SessionManager } from "./SessionManager.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import {
  checkerAt,
  ended,
  logged,
  newSession,
  quiet,
  text,
  testChecker,
  transcript
} from "./test/TestManager.ts"
import { tempDataDir } from "./test/TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const claude = { type: "agent", name: "Claude" } as const

let entries = 0
const entryOf = (sessionId: SessionId, body: Entry["body"], turn = 1): Entry => ({
  id: EntryId.make(`01a28d6d-51b4-7691-9683-${String(++entries).padStart(12, "0")}`),
  workstreamId,
  author: claude,
  session: { id: sessionId, turn },
  createdAt: entries,
  body
})
const decision = (sessionId: SessionId, choice: string, turn = 1) =>
  entryOf(
    sessionId,
    {
      type: "decision",
      choice,
      optionsRejected: "",
      rationale: "Because",
      authority: "own-call",
      needsReview: false,
      supersedes: [],
      links: []
    },
    turn
  )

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

/** Put an attempt in the store as the MCP tool would do before sending it. */
const decisionAttempt = (sessionId: SessionId, turn = 1) =>
  Effect.gen(function* () {
    const store = yield* CheckerStore
    yield* store.recordDecisionWrite({ sessionId, turn, workstreamId })
  })

const startTurn = Effect.fn("startTurn")(function* (sessionId: SessionId) {
  const manager = yield* SessionManager
  const driver = yield* FakeDriver
  yield* manager.prompt(sessionId, text("Do the work."))
  const agent = yield* driver.nextSession
  yield* agent.nextTurn
  return agent
})

/** Persist work at a turn boundary without a live driver, for worker tests. */
const dueTurn = (sessionId: SessionId, turn = 1) =>
  Effect.gen(function* () {
    yield* decisionAttempt(sessionId, turn)
    const store = yield* CheckerStore
    yield* store.recordTurn(sessionId, turn, { tree: "turn-tree", logCursor: 0 })
  })

describe("The checker", () => {
  it.effect(
    "keeps a start snapshot but skips turn snapshots when disabled or no decision was attempted",
    () =>
      Effect.gen(function* () {
        const checker = yield* Checker
        const store = yield* CheckerStore
        const manager = yield* SessionManager
        const session = yield* newSession()
        const start = yield* store.snapshot(session.id, "start")
        assert.isTrue(Option.isSome(start) && start.value.tree !== null)
        const agent = yield* startTurn(session.id)
        yield* decisionAttempt(session.id)
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        assert.isTrue(Option.isNone(yield* store.snapshot(session.id, turnPoint(1))))

        yield* checker.setSettings({ enabled: true })
        yield* manager.prompt(session.id, text("Write a report."))
        yield* agent.nextTurn
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn", 2)
        assert.isTrue(Option.isNone(yield* store.snapshot(session.id, turnPoint(2))))
        assert.strictEqual((yield* manager.list()).length, 1)
      }).pipe(Effect.provide(testChecker()))
  )

  const log: Array<Entry> = []
  const roles: Array<string> = []
  const attempts: Array<string> = []
  const refusals: Array<string> = []

  it.effect("starts a read-only checker in the reporting session's folder, with the evidence", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const updates = yield* UpdateLog
      const store = yield* CheckerStore
      const session = yield* reporting
      yield* startTurn(session.id)
      yield* updates.append(session.id, {
        sessionUpdate: "tool_call_update",
        toolCallId: ToolCallId.make("call"),
        name: "Bash",
        title: "npm install left-pad",
        status: "completed"
      })
      const ours = decision(session.id, "Use SQLite")
      const later = decision(session.id, "Not in this turn", 2)
      const theirs = decision(SessionId.make("01a28d6d-51b4-7691-9683-0000000000ff"), "x")
      const report = entryOf(session.id, { type: "report", text: "Done <now>." })
      log.push(ours, later, theirs, report)
      yield* decisionAttempt(session.id)
      assert.strictEqual((yield* manager.list()).length, 1)
      assert.isTrue(Option.isNone(yield* store.snapshot(session.id, turnPoint(1))))

      // Cancelling a turn does not undo a decision already written in it.
      yield* manager.cancel(session.id)
      yield* logged(session.id, "idle: cancelled")
      const agent = yield* driver.nextSession
      assert.isTrue(agent.options.checker)
      assert.strictEqual(agent.options.cwd, session.checkout.path)
      assert.strictEqual(agent.options.config.mode, driver.checkerMode)
      assert.deepStrictEqual(roles, ["checker"])
      const { prompt } = yield* agent.nextTurn
      const evidence = prompt[0]?.type === "text" ? prompt[0].text : ""
      assert.include(evidence, `for turn 1 of coding session ${session.id}`)
      assert.include(evidence, `<kunkodo-decision id="${ours.id}"`)
      assert.notInclude(evidence, later.id)
      assert.notInclude(evidence, theirs.id)
      assert.include(evidence, "Done &lt;now&gt;.")
      assert.include(evidence, "Show me new dependencies.")
      assert.include(evidence, "npm install left-pad")
      assert.include(evidence, "since it started")
      assert.isTrue(Option.isSome(yield* store.snapshot(session.id, turnPoint(1))))

      const sessions = yield* manager.list()
      const made = sessions.find(({ id }) => id === agent.options.sessionId)
      assert.deepStrictEqual(made?.checker, {
        turn: 1,
        reportingSessionId: session.id,
        workstreamId
      })
      assert.strictEqual(made?.title, 'Check of "Build the thing"')
      assert.deepStrictEqual(
        Option.getOrThrow(yield* (yield* CheckerStore).run(agent.options.sessionId)).decisionIds,
        [ours.id]
      )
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
      assert.strictEqual((yield* manager.list()).length, 2)
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, roles))))
  )

  it.effect(
    "takes each interval from the last completed check, even with newer turns already due",
    () =>
      Effect.gen(function* () {
        const driver = yield* FakeDriver
        const store = yield* CheckerStore
        const session = yield* reporting
        const first = decision(session.id, "Use SQLite", 1)
        const second = decision(session.id, "Keep backups", 2)
        const third = decision(session.id, "Rotate backups", 3)
        log.push(first, second, third)
        yield* dueTurn(session.id, 1)
        const firstChecker = yield* driver.nextSession
        yield* firstChecker.nextTurn

        yield* dueTurn(session.id, 2)
        yield* dueTurn(session.id, 3)
        assert.isTrue(Option.isNone(yield* store.nextPending))
        firstChecker.emit(ended) // No check, so the next interval still includes turn 1.

        const secondChecker = yield* driver.nextSession
        yield* secondChecker.nextTurn
        const run = Option.getOrThrow(yield* store.run(secondChecker.options.sessionId))
        assert.deepStrictEqual(run.decisionIds, [first.id, second.id])
        const checked = entryOf(secondChecker.options.sessionId, {
          type: "check",
          checkedTurn: { id: session.id, turn: 2 },
          results: [],
          undeclared: ""
        })
        log.push(checked)
        yield* store.markChecked(secondChecker.options.sessionId, checked.id)
        secondChecker.emit(ended)

        const thirdChecker = yield* driver.nextSession
        const { prompt } = yield* thirdChecker.nextTurn
        const said = prompt[0]?.type === "text" ? prompt[0].text : ""
        assert.include(said, "since its previous check")
        assert.include(said, '<kunkodo-diff from="turn-tree" to="turn-tree">')
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.run(thirdChecker.options.sessionId)).decisionIds,
          [third.id]
        )
      }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
  )

  it.effect("does not run a checker for a failed decision write", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const session = yield* reporting
      const agent = yield* startTurn(session.id)
      yield* decisionAttempt(session.id)
      agent.emit({
        type: "turn_ended",
        stopReason: "error",
        error: { code: 1, message: "Write failed" }
      })
      yield* logged(session.id, "idle: error")
      yield* quiet
      assert.strictEqual((yield* manager.list()).length, 1)
    }).pipe(Effect.provide(testChecker(coordinatorOf([], []))))
  )

  it.effect("closes a checker once it has written its check, without a word", () =>
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const session = yield* reporting
      log.push(decision(session.id, "Done."))
      yield* dueTurn(session.id)
      const agent = yield* driver.nextSession
      yield* agent.nextTurn
      const { prompt } = agent.turns[0] ?? { prompt: [] }
      assert.include(
        prompt[0]?.type === "text" ? prompt[0].text : "",
        "The decisions the session wrote since it started"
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
      log.push(decision(session.id, "Done."))
      yield* dueTurn(session.id)
      const agent = yield* driver.nextSession
      assert.strictEqual(agent.options.config.model, "checker-model")
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
  )

  it.effect("says in the reporting session when the checker could not start", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const session = yield* reporting
      yield* dueTurn(session.id)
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

  it.effect("refuses a model chosen for an agent that is no longer the checker's", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const store = yield* CheckerStore
      yield* checker.setSettings({ agent: "claude" })
      // Another client moved the checker to Codex, whose driver this one lacks.
      yield* store.setSettings({ agent: "codex" })
      const refused = yield* checker
        .setSettings({ model: "opus", expectedAgent: "claude" })
        .pipe(Effect.flip)
      assert.deepStrictEqual(refused, new CheckerAgentChanged({ agent: "codex" }))
      assert.deepStrictEqual(yield* checker.settings, {
        enabled: false,
        agent: "codex",
        rules: ""
      })
      yield* checker.setSettings({ agent: "claude" })
      assert.deepStrictEqual(
        yield* checker.setSettings({ model: "opus", expectedAgent: "claude" }),
        { enabled: false, agent: "claude", model: "opus", rules: "" }
      )
    }).pipe(Effect.provide(testChecker()))
  )

  it.effect("starts the checker that a stop kept from starting, at the next start", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      // The first run's Coordinator never answers: the checker is still being
      // prepared when the Agent Manager stops.
      const reached = yield* Deferred.make<void>()
      const stuck = fakeCoordinator(undefined, {
        ListEntries: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
      })
      const session = yield* Effect.gen(function* () {
        const checker = yield* Checker
        yield* checker.setSettings({ enabled: true })
        const made = yield* newSession({ title: "Stopped" })
        log.push(decision(made.id, "Done."))
        yield* dueTurn(made.id)
        yield* Deferred.await(reached)
        return made
      }).pipe(Effect.provide(checkerAt(dataDir, stuck)))
      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const agent = yield* driver.nextSession
        assert.isTrue(agent.options.checker)
        const checker = (yield* (yield* SessionManager).list()).find(
          ({ id }) => id === agent.options.sessionId
        )
        assert.strictEqual(checker?.checker?.reportingSessionId, session.id)
        assert.strictEqual(checker?.checker?.turn, 1)
      }).pipe(Effect.provide(checkerAt(dataDir, coordinatorOf(log, []))))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("runs no prompt of a checker until the Coordinator has attached it", () =>
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const session = yield* reporting
      log.push(decision(session.id, "Done."))
      yield* dueTurn(session.id)
      const agent = yield* driver.nextSession
      // The first attempt was cut off; the second attached it, before the agent opened.
      assert.deepStrictEqual(attempts, ["unconfirmed", "attached"])
      const run = yield* (yield* CheckerStore).run(agent.options.sessionId)
      assert.isTrue(Option.getOrThrow(run).attached)
    }).pipe(
      Effect.provide(
        testChecker(
          fakeCoordinator(
            () =>
              Effect.sync(() => {
                const next = attempts.length === 0 ? "unconfirmed" : "attached"
                attempts.push(next)
                return next === "attached"
                  ? ({ type: "attached", workstreamId, cursor: 1 } as const)
                  : ({ type: "failed", reason: "unconfirmed" } as const)
              }),
            { ListEntries: () => Effect.sync(() => ({ entries: [...log] })) }
          )
        )
      )
    )
  )

  it.effect("keeps a turn due when what prepares its checker is interrupted", () =>
    Effect.gen(function* () {
      const checker = yield* Checker
      const store = yield* CheckerStore
      yield* checker.setSettings({ enabled: true })
      const session = yield* newSession({ title: "Interrupted" })
      yield* dueTurn(session.id)
      yield* quiet
      assert.notInclude(yield* transcript(session.id), "error: The checker could not start")
      assert.deepStrictEqual(
        yield* store.nextPending,
        Option.some({ sessionId: session.id, turn: 1, workstreamId })
      )
    }).pipe(
      Effect.provide(
        testChecker(fakeCoordinator(undefined, { ListEntries: () => Effect.interrupt }))
      )
    )
  )

  it.effect("does not start a checker that the Coordinator would not attach", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const session = yield* reporting
      log.push(decision(session.id, "Done."))
      yield* dueTurn(session.id)
      const created = yield* Effect.gen(function* () {
        while (true) {
          const found = (yield* manager.list()).find((one) => one.checker !== undefined)
          if (found !== undefined) return found
          yield* Effect.yieldNow
        }
      })
      yield* logged(created.id, "closed")
      assert.deepStrictEqual(refusals, ["unconfirmed", "unconfirmed"])
      assert.include(yield* transcript(created.id), "error: Claude could not start")
      assert.strictEqual(driver.opens.length, 0)
    }).pipe(
      Effect.provide(
        testChecker(
          fakeCoordinator(
            () =>
              Effect.sync(() => {
                refusals.push("unconfirmed")
                return { type: "failed", reason: "unconfirmed" } as const
              }),
            { ListEntries: () => Effect.sync(() => ({ entries: [...log] })) }
          )
        )
      )
    )
  )

  it.effect("is found by its interval, never by a client's creation key", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const session = yield* reporting
      log.push(decision(session.id, "Done."))
      // A client that happens to use the checker's key for a session of its own.
      const theirs = yield* manager.create({
        projectId: session.projectId,
        agent: "claude",
        firstPrompt: {
          prompt: [{ type: "text", text: "mine" }],
          idempotencyKey: `checker:${session.id}:${workstreamId}:1`
        }
      })
      yield* dueTurn(session.id)
      const opened = [yield* driver.nextSession, yield* driver.nextSession]
      const agent = opened.find(({ options }) => options.checker === true)
      assert.isDefined(agent)
      assert.notStrictEqual(agent?.options.sessionId, theirs.id)
      agent?.emit(ended)
      yield* logged(agent?.options.sessionId ?? theirs.id, "closed")
      assert.isUndefined((yield* manager.get(theirs.id)).closedAt)
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
  )

  it.effect("is closed when its agent cannot start, with the reason in its transcript", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const session = yield* reporting
      log.push(decision(session.id, "Done."))
      driver.failOpen = new AgentError({ agent: "claude", message: "It cannot be kept read-only." })
      yield* dueTurn(session.id)
      const opening = yield* driver.nextOpen
      yield* logged(opening.sessionId, "closed")
      const said = yield* transcript(opening.sessionId)
      assert.include(said, "error: Claude could not start")
      assert.isDefined((yield* manager.get(opening.sessionId)).closedAt)
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
  )
})
