import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  AgentError,
  type Entry,
  EntryId,
  CheckerAgentChanged,
  InvalidConfigOption,
  type ProjectId,
  type Prompt,
  SessionId,
  StoreError,
  ToolCallId,
  WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { Checker } from "./Checker.ts"
import { CheckerStore, turnPoint } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { SessionManager } from "./SessionManager.ts"
import { fakeCoordinator, type ManagerHandlers } from "./test/FakeCoordinator.ts"
import { approvedDecision, decisionBoundary, reviewOf, workstreamOf } from "./test/StaleEntries.ts"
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

/** How many times `id` is in `ids`. */
const timesIn = (ids: ReadonlyArray<SessionId>, id: SessionId) =>
  ids.filter((one) => one === id).length

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const claude = { type: "agent", name: "Claude" } as const

let entrySequence = 0
const entryOf = (sessionId: SessionId, body: Entry["body"], turn = 1): Entry => ({
  id: EntryId.make(`01a28d6d-51b4-7691-9683-${String(++entrySequence).padStart(12, "0")}`),
  workstreamId,
  author: claude,
  session: { id: sessionId, turn },
  createdAt: entrySequence,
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

const attached = () => Effect.succeed({ type: "attached", workstreamId, cursor: 1 } as const)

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
    yield* store.recordTurn(sessionId, turn, { tree: "turn-tree", head: null, logCursor: 0 })
  })

describe("The checker", () => {
  it.effect("captures boundaries with the checker disabled or no decision attempted", () =>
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
      assert.isTrue(Option.isSome(yield* store.snapshot(session.id, turnPoint(1))))

      yield* checker.setSettings({ enabled: true })
      yield* manager.prompt(session.id, text("Write a report."))
      yield* agent.nextTurn
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn", 2)
      assert.isTrue(Option.isSome(yield* store.snapshot(session.id, turnPoint(2))))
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
          results: [first, second].map(({ id }) => ({
            decisionId: id,
            result: "corroborated",
            reason: "Checked"
          })),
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

  it.effect("checks a decision recorded after its turn went idle, at the next turn's end", () =>
    Effect.gen(function* () {
      const entries: Array<Entry> = []
      yield* Effect.gen(function* () {
        const session = yield* reporting
        const manager = yield* SessionManager
        const store = yield* CheckerStore
        const driver = yield* FakeDriver
        const agent = yield* startTurn(session.id)
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        assert.isTrue(Option.isSome(yield* store.snapshot(session.id, turnPoint(1))))

        const late = decision(session.id, "Arrived after turn one")
        yield* decisionAttempt(session.id)
        entries.push(late)
        yield* manager.prompt(session.id, text("A turn with no decisions"))
        yield* agent.nextTurn
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn", 2)
        const checker = yield* driver.nextSession
        const run = Option.getOrThrow(yield* store.run(checker.options.sessionId))
        assert.strictEqual(run.turn, 2)
        assert.deepStrictEqual(run.decisionIds, [late.id])
      }).pipe(Effect.provide(testChecker(coordinatorOf(entries, []))))
    })
  )

  it.effect(
    "checks a late decision of an already checked turn without rechecking its first decision",
    () =>
      Effect.gen(function* () {
        const entries: Array<Entry> = []
        const reading = yield* Deferred.make<void>()
        const releaseRead = yield* Deferred.make<void>()
        let firstRead = true
        const coordinator = fakeCoordinator(
          () => Effect.succeed({ type: "attached", workstreamId, cursor: 1 }),
          {
            ListEntries: () =>
              Effect.gen(function* () {
                const visible = [...entries]
                if (firstRead) {
                  firstRead = false
                  yield* Deferred.succeed(reading, undefined)
                  yield* Deferred.await(releaseRead)
                }
                return { entries: visible }
              })
          }
        )
        yield* Effect.gen(function* () {
          const session = yield* reporting
          const manager = yield* SessionManager
          const store = yield* CheckerStore
          const driver = yield* FakeDriver
          const agent = yield* startTurn(session.id)
          const first = decision(session.id, "First decision")
          yield* decisionAttempt(session.id)
          entries.push(first)
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn")
          yield* Deferred.await(reading)

          // The first interval is pending and has already read the Coordinator.
          const late = decision(session.id, "Late decision")
          yield* decisionAttempt(session.id)
          entries.push(late)
          yield* Deferred.succeed(releaseRead, undefined)
          const firstChecker = yield* driver.nextSession
          yield* firstChecker.nextTurn
          const check = entryOf(firstChecker.options.sessionId, {
            type: "check",
            checkedTurn: { id: session.id, turn: 1 },
            results: [{ decisionId: first.id, result: "corroborated", reason: "Checked" }],
            undeclared: ""
          })
          entries.push(check)
          yield* store.markChecked(firstChecker.options.sessionId, check.id)
          firstChecker.emit(ended)
          yield* logged(firstChecker.options.sessionId, "closed")

          yield* manager.prompt(session.id, text("A turn with no decisions"))
          yield* agent.nextTurn
          agent.emit(ended)
          const nextChecker = yield* driver.nextSession
          const run = Option.getOrThrow(yield* store.run(nextChecker.options.sessionId))
          assert.strictEqual(run.turn, 2)
          assert.deepStrictEqual(run.decisionIds, [late.id])
        }).pipe(Effect.provide(testChecker(coordinator)))
      })
  )

  it.effect("waits for an in-flight decision and captures before dispatching a queued prompt", () =>
    Effect.gen(function* () {
      const entries: Array<Entry> = []
      yield* Effect.gen(function* () {
        const session = yield* reporting
        const manager = yield* SessionManager
        const store = yield* CheckerStore
        const driver = yield* FakeDriver
        const agent = yield* startTurn(session.id)
        const writing = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<void>()
        const written = decision(session.id, "Written while the turn is ending")
        const write = yield* store
          .withDecisionWrites(
            session.id,
            Effect.gen(function* () {
              yield* decisionAttempt(session.id)
              yield* Deferred.succeed(writing, undefined)
              yield* Deferred.await(finish)
              entries.push(written)
            })
          )
          .pipe(Effect.forkChild)
        yield* Deferred.await(writing)
        yield* manager.prompt(session.id, text("Next"))
        const { headCursor } = yield* manager.get(session.id)
        agent.emit(ended)
        yield* quiet
        assert.strictEqual(agent.turns.length, 1)
        assert.isTrue(Option.isNone(yield* store.snapshot(session.id, turnPoint(1))))
        yield* Deferred.succeed(finish, undefined)
        yield* Fiber.join(write)
        yield* agent.nextTurn
        const snapshot = Option.getOrThrow(yield* store.snapshot(session.id, turnPoint(1)))
        assert.strictEqual(snapshot.logCursor, headCursor)
        const checker = yield* driver.nextSession
        assert.deepStrictEqual(
          Option.getOrThrow(yield* store.run(checker.options.sessionId)).decisionIds,
          [written.id]
        )
      }).pipe(Effect.provide(testChecker(coordinatorOf(entries, []))))
    })
  )

  it.effect("recovers a cut-off running turn and checks its recorded decision on restart", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const entries: Array<Entry> = []
      const { id, headCursor } = yield* Effect.gen(function* () {
        const session = yield* reporting
        yield* startTurn(session.id)
        yield* decisionAttempt(session.id)
        entries.push(decision(session.id, "Committed before shutdown"))
        const running = yield* (yield* SessionManager).get(session.id)
        assert.strictEqual(running.state, "running")
        return running
      }).pipe(Effect.provide(checkerAt(dataDir)))

      yield* Effect.gen(function* () {
        const store = yield* CheckerStore
        const snapshot = Option.getOrThrow(yield* store.snapshot(id, turnPoint(1)))
        assert.strictEqual(snapshot.logCursor, headCursor)
        assert.isAbove((yield* (yield* SessionManager).get(id)).headCursor, snapshot.logCursor)
        const checker = yield* (yield* FakeDriver).nextSession
        const run = Option.getOrThrow(yield* store.run(checker.options.sessionId))
        assert.strictEqual(run.reportingSessionId, id)
        assert.strictEqual(run.turn, 1)
        assert.deepStrictEqual(run.decisionIds, [entries[0]!.id])
      }).pipe(Effect.provide(checkerAt(dataDir, coordinatorOf(entries, []))))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps running after a local StoreError while reading due turns", () =>
    Effect.gen(function* () {
      const entries: Array<Entry> = []
      const failed = yield* Deferred.make<void>()
      let failNextRead = true
      yield* Effect.gen(function* () {
        const session = yield* reporting
        entries.push(decision(session.id, "Check after recovery"))
        yield* dueTurn(session.id)
        yield* Deferred.await(failed)
        yield* TestClock.adjust("1 second")
        const checker = yield* (yield* FakeDriver).nextSession
        assert.isTrue(checker.options.checker)
      }).pipe(
        Effect.provide(
          testChecker(coordinatorOf(entries, []), (store) => ({
            ...store,
            duePending: Effect.gen(function* () {
              if (!failNextRead) return yield* store.duePending
              failNextRead = false
              yield* Deferred.succeed(failed, undefined)
              return yield* new StoreError({ message: "Temporary read failure" })
            })
          }))
        )
      )
    })
  )

  for (const failure of ["store", "connection"] as const) {
    it.effect(`keeps a turn due and backs off on a ListEntries ${failure} failure`, () =>
      Effect.gen(function* () {
        const entries: Array<Entry> = []
        const attempted = yield* Deferred.make<void>()
        let reads = 0
        const connected = fakeCoordinator(attached, {
          ListEntries: () =>
            Effect.gen(function* () {
              reads++
              if (failure === "store" && reads === 1) {
                yield* Deferred.succeed(attempted, undefined)
                return yield* new StoreError({ message: "The Coordinator store is unavailable" })
              }
              return { entries: [...entries] }
            })
        })
        const refusedOnce = Layer.effect(
          CoordinatorConnection,
          Effect.gen(function* () {
            const live = yield* CoordinatorConnection
            return CoordinatorConnection.of({
              ...live,
              manager: (use) =>
                Effect.gen(function* () {
                  if (reads > 0) return yield* live.manager(use)
                  reads++
                  yield* Deferred.succeed(attempted, undefined)
                  return yield* new CoordinatorConnectionError({ step: "listener" })
                })
            })
          })
        ).pipe(Layer.provide(connected))
        yield* Effect.gen(function* () {
          const session = yield* reporting
          const store = yield* CheckerStore
          entries.push(decision(session.id, "Check when the Coordinator answers"))
          yield* dueTurn(session.id)
          yield* Deferred.await(attempted)
          yield* TestClock.adjust("999 millis")
          assert.strictEqual(reads, 1)
          assert.deepStrictEqual(Option.getOrThrow(yield* store.nextPending), {
            sessionId: session.id,
            workstreamId,
            turn: 1
          })
          yield* TestClock.adjust("1 millis")
          const checker = yield* (yield* FakeDriver).nextSession
          assert.isTrue(checker.options.checker)
          assert.isFalse(
            (yield* transcript(session.id)).includes("error: The checker could not start")
          )
        }).pipe(Effect.provide(testChecker(failure === "store" ? connected : refusedOnce)))
      })
    )
  }

  it.effect("clears a turn with a notice when the Coordinator says the workstream is missing", () =>
    Effect.gen(function* () {
      const session = yield* reporting
      const store = yield* CheckerStore
      yield* dueTurn(session.id)
      yield* logged(session.id, "error: The checker could not start")
      yield* quiet
      assert.isTrue(Option.isNone(yield* store.nextPending))
    }).pipe(
      Effect.provide(
        testChecker(
          fakeCoordinator(undefined, {
            ListEntries: () => Effect.fail(new WorkstreamNotFound({ workstreamId }))
          })
        )
      )
    )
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
      const driver = yield* FakeDriver
      driver.failStatus = new AgentError({ agent: "claude", message: "Agent unavailable" })
      log.push(decision(session.id, "Needs a checker"))
      yield* dueTurn(session.id)
      yield* logged(session.id, "error: The checker could not start")
      assert.strictEqual((yield* manager.list()).length, 1)
    }).pipe(Effect.provide(testChecker(coordinatorOf(log, []))))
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

/**
 * A Coordinator with every session in `inWorkstream`, whose log is `log` as
 * it is when read.
 */
const touchingCoordinator = (log: Array<Entry>, inWorkstream = workstreamId) =>
  fakeCoordinator(attached, {
    FindSessionWorkstream: () => Effect.succeed({ workstream: workstreamOf(inWorkstream) }),
    ListEntries: () => Effect.sync(() => ({ entries: [...log] }))
  } satisfies ManagerHandlers)

/**
 * Another session of the project of `of`, with its turn 1 kept as a
 * boundary that evidenced decisions in the workstream, its turn having
 * changed `files`, and its approved decision `choice` in `log`. Unless
 * `evidenced` is false, its evidence is written; `deliver` writes it then.
 */
const earlierDecision = (
  of: { readonly projectId: ProjectId },
  log: Array<Entry>,
  choice: string,
  files: ReadonlyArray<string>,
  evidenced = true
) =>
  Effect.gen(function* () {
    const manager = yield* SessionManager
    const store = yield* CheckerStore
    const writer = yield* manager.create({ projectId: of.projectId, agent: "claude" })
    yield* decisionBoundary(writer.id, workstreamId, files, { delivered: evidenced })
    const made = approvedDecision(workstreamId, of.projectId, choice, files, {
      id: writer.id,
      turn: 1
    })
    log.push(made.decision, made.approval)
    const deliver = Effect.gen(function* () {
      log.push(made.evidence)
      yield* store.clearEvidence({ sessionId: writer.id, turn: 1, workstreamId })
    })
    if (evidenced) log.push(made.evidence)
    return { decision: made.decision, deliver }
  })

const promptOf = ({ prompt }: { readonly prompt: Prompt }) =>
  prompt[0]?.type === "text" ? prompt[0].text : ""

const runOf = Effect.fn("runOf")(function* (sessionId: SessionId) {
  return Option.getOrThrow(yield* (yield* CheckerStore).run(sessionId))
})

describe("The checker of approved decisions a turn touched", () => {
  it.effect("checks a turn that wrote no decision, for a verdict on each touched one", () => {
    const log: Array<Entry> = []
    return Effect.gen(function* () {
      const driver = yield* FakeDriver
      const session = yield* reporting
      const touched = yield* earlierDecision(session, log, "Use SQLite", ["src/db.ts"])
      const untouched = yield* earlierDecision(session, log, "Name it", ["x.md"])
      const agent = yield* startTurn(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")

      const checker = yield* driver.nextSession
      assert.isTrue(checker.options.checker)
      const evidence = promptOf(yield* checker.nextTurn)
      assert.include(evidence, "The session wrote no decisions since it started. Give no results.")
      assert.include(
        evidence,
        `<kunkodo-approved-decision id="${touched.decision.id}" authority="own-call" touched-files="src/db.ts">`
      )
      assert.include(evidence, "Choice: Use SQLite")
      assert.include(evidence, "- src/db.ts (modified, +2 -1)")
      assert.include(evidence, "+chosen")
      assert.include(evidence, "in `stale`, one verdict, upended or holds")
      assert.notInclude(evidence, untouched.decision.id)
      assert.notInclude(evidence, "<kunkodo-decision ")
      const run = yield* runOf(checker.options.sessionId)
      assert.deepStrictEqual(run.decisionIds, [])
      assert.deepStrictEqual(run.staleIds, [touched.decision.id])
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["src/db.ts"])))
  })

  it.effect("waits for the touched evidence to be written before it checks", () => {
    const log: Array<Entry> = []
    return Effect.gen(function* () {
      const driver = yield* FakeDriver
      const manager = yield* SessionManager
      const session = yield* reporting
      const touched = yield* earlierDecision(session, log, "Use SQLite", ["a.ts"], false)
      const agent = yield* startTurn(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      yield* quiet
      assert.strictEqual((yield* manager.list()).length, 2)
      yield* touched.deliver
      const checker = yield* driver.nextSession
      yield* checker.nextTurn
      assert.deepStrictEqual((yield* runOf(checker.options.sessionId)).staleIds, [
        touched.decision.id
      ])
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"])))
  })

  it.effect(
    "checks a turn's own decisions while a touched evidence is stuck, and the touch later",
    () => {
      const log: Array<Entry> = []
      return Effect.gen(function* () {
        const driver = yield* FakeDriver
        const manager = yield* SessionManager
        const session = yield* reporting
        // Its evidence keeps failing: the touch of turn 1 waits for it.
        const stuck = yield* earlierDecision(session, log, "Use SQLite", ["a.ts"], false)
        const agent = yield* startTurn(session.id)
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        yield* quiet
        assert.strictEqual((yield* manager.list()).length, 2)

        // Turn 2 writes a decision of its own: that check runs now.
        const own = decision(session.id, "Add a cache", 2)
        log.push(own)
        yield* manager.prompt(session.id, text("More."))
        yield* agent.nextTurn
        yield* decisionAttempt(session.id, 2)
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn", 2)
        const first = yield* driver.nextSession
        yield* first.nextTurn
        const ownRun = yield* runOf(first.options.sessionId)
        assert.deepStrictEqual(
          { turn: ownRun.turn, decisionIds: ownRun.decisionIds, staleIds: ownRun.staleIds },
          { turn: 2, decisionIds: [own.id], staleIds: [] }
        )

        // Once the evidence is written, the touch is checked after all.
        yield* stuck.deliver
        const later = yield* driver.nextSession
        yield* later.nextTurn
        assert.deepStrictEqual((yield* runOf(later.options.sessionId)).staleIds, [
          stuck.decision.id
        ])
      }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"])))
    }
  )

  it.effect("gives touched decisions beside the turn's own, and their checks wait in order", () => {
    const log: Array<Entry> = []
    return Effect.gen(function* () {
      const driver = yield* FakeDriver
      const manager = yield* SessionManager
      const session = yield* reporting
      const touched = yield* earlierDecision(session, log, "Use SQLite", ["a.ts"])
      const own = decision(session.id, "Add a cache")
      log.push(own)
      const agent = yield* startTurn(session.id)
      yield* decisionAttempt(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      const first = yield* driver.nextSession
      yield* first.nextTurn
      const run = yield* runOf(first.options.sessionId)
      assert.deepStrictEqual(run.decisionIds, [own.id])
      assert.deepStrictEqual(run.staleIds, [touched.decision.id])
      // Its own turn's evidence written, as the evidence worker would.
      yield* (yield* CheckerStore).clearEvidence({ sessionId: session.id, turn: 1, workstreamId })

      // The next turn touches it again: its check waits for the first to close.
      yield* manager.prompt(session.id, text("More."))
      yield* agent.nextTurn
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn", 2)
      yield* quiet
      assert.strictEqual((yield* manager.list()).length, 3)
      first.emit(ended)
      const second = yield* driver.nextSession
      yield* second.nextTurn
      // Due for its touch alone: none of the session's own decisions.
      assert.deepStrictEqual(yield* runOf(second.options.sessionId), {
        turn: 2,
        reportingSessionId: session.id,
        workstreamId,
        decisionIds: [],
        staleIds: [touched.decision.id],
        attached: true,
        checkId: null
      })
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"])))
  })

  it.effect("checks by the checker's setting at the boundary, whenever it changes", () => {
    const log: Array<Entry> = []
    return Effect.gen(function* () {
      const driver = yield* FakeDriver
      const manager = yield* SessionManager
      const checker = yield* Checker
      const session = yield* newSession()
      yield* earlierDecision(session, log, "Use SQLite", ["a.ts"])
      const agent = yield* startTurn(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      // Turned on after a boundary taken with it off: no check of that turn.
      yield* checker.setSettings({ enabled: true })
      yield* quiet
      assert.strictEqual((yield* manager.list()).length, 2)

      yield* manager.prompt(session.id, text("Again."))
      yield* agent.nextTurn
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn", 2)
      // Turned off after a boundary taken with it on: that turn is checked.
      yield* checker.setSettings({ enabled: false })
      const checking = yield* driver.nextSession
      assert.isTrue(checking.options.checker)
      assert.strictEqual((yield* runOf(checking.options.sessionId)).turn, 2)
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"])))
  })

  it.effect("starts no checker for a decision a person reviewed since", () => {
    const log: Array<Entry> = []
    return Effect.gen(function* () {
      const manager = yield* SessionManager
      const store = yield* CheckerStore
      const session = yield* reporting
      const disputed = yield* earlierDecision(session, log, "Use SQLite", ["a.ts"])
      log.push(reviewOf(workstreamId, disputed.decision, "dispute"))
      const agent = yield* startTurn(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      // Kept at the boundary; the checker, reading the log, finds it
      // disputed, starts none, and judges the touch with nothing in force.
      while (Option.isSome(yield* store.nextPending)) yield* Effect.yieldNow
      assert.deepStrictEqual(
        yield* store.touches({ sessionId: session.id, turn: 1, workstreamId }),
        []
      )
      assert.strictEqual((yield* manager.list()).length, 2)
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"])))
  })

  it.effect("checks a touch in its own workstream, wherever the session is now", () => {
    const log: Array<Entry> = []
    const elsewhere = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000c0")
    return Effect.gen(function* () {
      const driver = yield* FakeDriver
      const manager = yield* SessionManager
      const checker = yield* Checker
      const session = yield* newSession()
      const touched = yield* earlierDecision(session, log, "Use SQLite", ["a.ts"])
      // A decision of the session's own in that workstream, never checked.
      const own = decision(session.id, "Unchecked")
      log.push(own)
      const agent = yield* startTurn(session.id)
      yield* decisionAttempt(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      yield* (yield* CheckerStore).clearEvidence({ sessionId: session.id, turn: 1, workstreamId })
      // Moved to another workstream, the session touches the decision again.
      yield* checker.setSettings({ enabled: true })
      yield* manager.prompt(session.id, text("Again."))
      yield* agent.nextTurn
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn", 2)
      const checking = yield* driver.nextSession
      yield* checking.nextTurn
      const run = yield* runOf(checking.options.sessionId)
      assert.strictEqual(run.workstreamId, workstreamId)
      assert.deepStrictEqual(run.staleIds, [touched.decision.id])
      // Only its touch made the turn due: no decision of its own is given.
      assert.deepStrictEqual(run.decisionIds, [])
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log, elsewhere), undefined, ["a.ts"])))
  })

  it.effect("compares a turn with a boundary committed while its files are listed", () => {
    const log: Array<Entry> = []
    const hooks: { beforeChanged?: Effect.Effect<void> } = {}
    return Effect.gen(function* () {
      const store = yield* CheckerStore
      const session = yield* newSession()
      const made = Effect.gen(function* () {
        delete hooks.beforeChanged
        yield* earlierDecision(session, log, "Use SQLite", ["a.ts"])
      })
      const context = yield* Effect.context<SessionManager | CheckerStore>()
      // The project's first boundary that evidences decisions commits while
      // this turn's changed files are being listed.
      hooks.beforeChanged = made.pipe(Effect.provide(context), Effect.orDie)
      const agent = yield* startTurn(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      assert.strictEqual((yield* store.notices(session.id)).length, 1)
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"], hooks)))
  })

  it.effect("tells the working agent in its next prompt, with the checker off", () => {
    const log: Array<Entry> = []
    return Effect.gen(function* () {
      const manager = yield* SessionManager
      const session = yield* newSession()
      const touched = yield* earlierDecision(session, log, "Use SQLite", ["a.ts"])
      const agent = yield* startTurn(session.id)
      agent.emit(ended)
      yield* logged(session.id, "idle: end_turn")
      yield* manager.prompt(session.id, text("Next."))
      const next = yield* agent.nextTurn
      assert.include(next.context ?? "", `<kunkodo-touched-decision id="${touched.decision.id}"`)
      assert.include(next.context ?? "", 'turns="1" files="a.ts"')
      assert.strictEqual((yield* manager.list()).length, 2)
    }).pipe(Effect.provide(testChecker(touchingCoordinator(log), undefined, ["a.ts"])))
  })
})

describe("The checker's retries", () => {
  it.effect("wait for each failing session alone, while others' checks go on", () => {
    const log: Array<Entry> = []
    const reads: Array<SessionId> = []
    const failing = new Set<SessionId>()
    const coordinator = fakeCoordinator(attached, {
      ListEntries: ({ sessionId }) =>
        Effect.suspend(() => {
          reads.push(sessionId)
          return failing.has(sessionId)
            ? Effect.fail(new StoreError({ message: "The log cannot be read" }))
            : Effect.succeed({ entries: [...log] })
        })
    } satisfies ManagerHandlers)
    return Effect.gen(function* () {
      const driver = yield* FakeDriver
      const first = yield* reporting
      const second = yield* newSession()
      const healthy = yield* newSession()
      failing.add(first.id).add(second.id)
      for (const { id } of [first, second, healthy]) log.push(decision(id, "A decision"))
      // The failing ones are due first.
      for (const { id } of [first, second, healthy]) yield* dueTurn(id)
      const checker = yield* driver.nextSession
      assert.strictEqual((yield* runOf(checker.options.sessionId)).reportingSessionId, healthy.id)
      // Each is tried again once its own wait is over.
      const before = [timesIn(reads, first.id), timesIn(reads, second.id)]
      assert.deepStrictEqual(before, [1, 1])
      yield* TestClock.adjust("1 second")
      yield* quiet
      assert.deepStrictEqual([timesIn(reads, first.id), timesIn(reads, second.id)], [2, 2])
      // The wait doubles while the failures go on.
      yield* TestClock.adjust("1 second")
      yield* quiet
      assert.deepStrictEqual([timesIn(reads, first.id), timesIn(reads, second.id)], [2, 2])
      yield* TestClock.adjust("1 second")
      yield* quiet
      assert.deepStrictEqual([timesIn(reads, first.id), timesIn(reads, second.id)], [3, 3])
    }).pipe(Effect.provide(testChecker(coordinator)))
  })
})
