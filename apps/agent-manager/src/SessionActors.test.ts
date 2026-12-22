import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import {
  AgentCliMissing,
  EntryId,
  AgentCliTooOld,
  AgentError,
  AgentNotLoggedIn,
  type AgentKind,
  type Entry,
  InvalidConfigOption,
  type PermissionOutcome,
  type QuestionOutcome,
  type SessionId,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import {
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  References,
  Scope,
  Stream
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { type DriverEvent, AgentSessionLost } from "./AgentDriver.ts"
import { CheckerStore } from "./CheckerStore.ts"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { approvedDecision, decisionBoundary, reviewOf, workstreamOf } from "./test/StaleEntries.ts"
import { FakeCheckouts } from "./test/FakeCheckouts.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { McpTokens } from "./McpTokens.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { noticeWait, SessionManager } from "./SessionManager.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { SessionStore } from "./SessionStore.ts"
import {
  asks,
  brief,
  ended,
  logged,
  managerAt,
  newSession,
  quiet,
  says,
  startTurn,
  TestManager,
  testMcpUrl,
  text,
  transcript
} from "./test/TestManager.ts"
import { allow, interleaved, refuse, tempDataDir } from "./test/TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const couldNotStart = "error: Claude could not start"
const stoppedNotice = "info: 1 waiting prompt was dropped"
const restarted = /Agent Manager restarted.*lost.*last message itself/s

/** Puts off `self` by some number of steps, to try every order of a race. */
const after = <A, E, R>(steps: number, self: Effect.Effect<A, E, R>) =>
  Effect.forEach(Array.from({ length: steps }), () => Effect.yieldNow, { discard: true }).pipe(
    Effect.andThen(self)
  )

const pendingIds = Effect.fnUntraced(function* (id: SessionId) {
  const manager = yield* SessionManager
  return (yield* manager.listPendingPermissions(id)).map((request) => request.id)
})

/** The setting as the environment gives it, in minutes. */
const idleTimeout = (env: Record<string, string>) =>
  Effect.map(SessionSettings, (settings) => Duration.toMinutes(settings.idleTimeout)).pipe(
    Effect.provide(
      SessionSettings.layer.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
      )
    )
  )

/** Every process is retired by the next change of its config. */
const retireOnChange = (driver: FakeDriver["Service"]) =>
  Effect.sync(() => {
    driver.takeConfig = (config) => {
      driver.sessions.at(-1)?.emit({ type: "retired" })
      return config
    }
  })

const selected = (optionId: string): PermissionOutcome => ({ outcome: "selected", optionId })

layer(TestManager, { buildPerTest: true })("SessionActors: turns", (it) => {
  it.effect("accepts a prompt at once, and runs it with what the agent does in the log", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const sessions = yield* SessionStore
      const driver = yield* FakeDriver
      const { id, checkout, config } = yield* newSession({ model: "opus" })
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)

      // The agent has not started yet.
      const { messageId } = yield* manager.prompt(id, text("hello"))
      assert.deepStrictEqual(yield* transcript(id), ["user: hello"])

      yield* Deferred.succeed(open, undefined)
      const agent = yield* driver.nextSession
      const { kunkodo, ...options } = agent.options
      assert.deepStrictEqual(options, { sessionId: id, cwd: checkout.path, config })
      // The MCP server, with a token of this process's own for the session.
      assert.strictEqual(kunkodo.url, testMcpUrl)
      const caller = yield* (yield* McpTokens).callerOf(Redacted.value(kunkodo.token))
      assert.deepStrictEqual(
        caller,
        Option.some({ sessionId: id, agent: "claude" as const, checker: false })
      )
      assert.deepStrictEqual(yield* agent.nextTurn, { messageId, prompt: text("hello") })
      agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      agent.emit(says("hi"))
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")

      assert.deepStrictEqual(yield* transcript(id), [
        "user: hello",
        "running",
        "agent: hi",
        "idle: end_turn"
      ])
      assert.strictEqual((yield* manager.get(id)).state, "idle")
      assert.strictEqual((yield* sessions.resumeState(id)).nativeSessionId, "native_1")
      assert.isFalse(
        JSON.stringify(yield* manager.readUpdates(id, { limit: 99 })).includes("native_1")
      )
    })
  )

  it.effect("holds prompts while a turn runs, and runs them in order", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      yield* manager.prompt(id, text("two"))
      yield* manager.prompt(id, text("three"))
      yield* quiet
      assert.strictEqual(agent.turns.length, 1)

      agent.emit(ended)
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("two"))
      agent.emit({ type: "turn_ended", stopReason: "error", error: { code: 7, message: "no" } })
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("three"))
      agent.emit(ended)
      yield* logged(id, "idle: end_turn", 2)

      assert.deepStrictEqual(yield* transcript(id), [
        "user: one",
        "running",
        "user: two",
        "user: three",
        "idle: end_turn",
        "running",
        "idle: error",
        "running",
        "idle: end_turn"
      ])
      assert.strictEqual(driver.opens.length, 1)
    })
  )

  it.effect("runs a retried prompt once", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const driver = yield* FakeDriver
      const send = manager.prompt(id, text("hello"), "key-1")
      const ids = yield* interleaved([send, send, send])
      assert.strictEqual(new Set(ids.map(({ messageId }) => messageId)).size, 1)
      const agent = yield* driver.nextSession
      yield* agent.nextTurn
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      assert.deepStrictEqual(yield* send, ids[0])
      yield* quiet
      assert.strictEqual(agent.turns.length, 1)
    })
  )

  it.effect("keeps a prompt whose agent cannot start, says why, and waits for the user", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const agentIs = { agent: "claude", requiredVersion: "2.1.326" } as const
      for (const [error, why] of [
        [new AgentCliMissing(agentIs), "Claude is not installed. Version 2.1.326"],
        [new AgentCliTooOld({ ...agentIs, foundVersion: "2.0.1" }), "Claude 2.0.1 is too old."],
        [new AgentNotLoggedIn({ agent: "claude" }), "Claude is not logged in."],
        [new AgentError({ agent: "claude", message: "Exit code 3." }), "Exit code 3."]
      ] as const) {
        const { id } = yield* newSession()
        const opens = driver.opens.length
        driver.failOpen = error
        yield* manager.prompt(id, text("one"), "key-1")
        yield* logged(id, couldNotStart)
        const { updates } = yield* manager.readUpdates(id, { limit: 10 })
        const notice = updates.at(-1)?.update
        assert.isTrue(
          notice?.sessionUpdate === "notice" && notice.description?.startsWith(why),
          JSON.stringify(notice)
        )
        assert.include(
          JSON.stringify(notice),
          "tried again with your next prompt, when you change the model or mode, or when the Agent Manager restarts."
        )
        assert.strictEqual((yield* manager.get(id)).state, "idle")

        // Nothing tries again by itself.
        yield* TestClock.adjust("2 hours")
        assert.strictEqual(driver.opens.length, opens + 1)

        // Another prompt does, and so does a retry of the same one.
        driver.failOpen = error
        yield* manager.prompt(id, text("one"), "key-1")
        yield* logged(id, couldNotStart, 2)
        yield* manager.prompt(id, text("two"))
        const agent = yield* driver.nextSession
        assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("one"))
        agent.emit(ended)
        assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("two"))
        assert.strictEqual(driver.opens.length, opens + 3)
      }
    })
  )

  it.effect("tries again after a config change, which may be what was wrong", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession({ model: "gone" })
      driver.failOpen = new AgentError({ agent: "claude", message: "No such model" })
      yield* manager.prompt(id, text("hello"))
      yield* logged(id, couldNotStart)

      yield* manager.setConfig(id, "model", "opus")

      const agent = yield* driver.nextSession
      assert.strictEqual(agent.options.config.model, "opus")
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("hello"))
    })
  )

  it.effect("gives up on an agent that does not start in time", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      driver.holdOpen = Effect.never
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* TestClock.adjust("1 minute")
      yield* logged(id, couldNotStart)
      delete driver.holdOpen
      yield* manager.prompt(id, text("again"))
      assert.deepStrictEqual((yield* (yield* driver.nextSession).nextTurn).prompt, text("hello"))
    })
  )

  it.effect("does not go round and round with an agent that exits as soon as it starts", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      driver.exitOnOpen = true
      yield* manager.prompt(id, text("hello"))
      yield* logged(id, couldNotStart)
      yield* quiet
      yield* TestClock.adjust("1 hour")
      assert.strictEqual(driver.opens.length, 1)
      assert.deepStrictEqual(yield* transcript(id), ["user: hello", couldNotStart])
    })
  )

  it.effect("ends a turn the agent does not accept, and runs the next on a new process", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      driver.failStartTurn = new AgentError({ agent: "claude", message: "Broken pipe" })
      yield* manager.prompt(id, text("one"))
      yield* manager.prompt(id, text("two"))
      const first = yield* driver.nextSession
      const second = yield* driver.nextSession
      assert.deepStrictEqual((yield* second.nextTurn).prompt, text("two"))
      assert.isTrue(first.closed)
      assert.isFalse(driver.overlapped)
      assert.deepStrictEqual(yield* transcript(id), [
        "user: one",
        "user: two",
        "running",
        "idle: error",
        "running"
      ])
    })
  )

  it.effect("keeps one session's trouble from the others", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const stuck = yield* newSession()
      const broken = yield* newSession()
      const well = yield* newSession()

      // A bug in a driver, and an agent that never starts.
      driver.holdOpen = Effect.die(new Error("a bug"))
      yield* manager.prompt(broken.id, text("hello"))
      yield* logged(broken.id, couldNotStart)
      driver.holdOpen = Effect.never
      yield* manager.prompt(stuck.id, text("hello"))
      yield* quiet
      delete driver.holdOpen

      const agent = yield* startTurn(well.id)
      agent.emit(ended)
      yield* logged(well.id, "idle: end_turn")

      yield* manager.prompt(broken.id, text("again"))
      yield* (yield* driver.nextSession).nextTurn
    })
  )

  it.effect("ends the turn when what the agent does cannot be stored", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const sessions = yield* SessionStore
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      yield* refuse("INSERT ON session_updates")
      agent.emit(says("lost"))
      yield* quiet
      assert.isTrue(agent.closed)
      yield* allow

      // Not even the end could be stored, so the next turn settles it first.
      assert.deepStrictEqual(yield* sessions.listUnfinished, [id])
      yield* manager.prompt(id, text("two"))
      yield* (yield* driver.nextSession).nextTurn
      assert.deepStrictEqual(yield* transcript(id), [
        "user: one",
        "running",
        "user: two",
        "idle: error",
        "running"
      ])
    })
  )
})

// What a client waits for before it shows the log's version of its own action
// in place of its guess (decision 0022).
layer(TestManager, { buildPerTest: true })("SessionActors: the cursor of an action", (it) => {
  /** The update that the log has at a cursor, in brief. */
  const at = Effect.fnUntraced(function* (sessionId: SessionId, cursor: number) {
    const manager = yield* SessionManager
    const { updates } = yield* manager.readUpdates(sessionId, {
      afterCursor: cursor - 1,
      limit: 1
    })
    return updates.map(({ update }) => brief(update))
  })

  it.effect("answers a prompt with the cursor of its message, and a retry with the same", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "first")

      // Held behind the running turn, with output still coming in.
      agent.emit(says("working"))
      yield* logged(id, "agent: working")
      const second = yield* manager.prompt(id, text("second"), "key")
      assert.deepStrictEqual(yield* at(id, second.cursor), ["user: second"])

      agent.emit(says("more"))
      yield* logged(id, "agent: more")
      assert.isAbove((yield* manager.get(id)).headCursor, second.cursor)
      assert.deepStrictEqual(yield* manager.prompt(id, text("again"), "key"), second)
    })
  )

  it.effect("answers a permission with the cursor of its resolution", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      agent.emit(asks("a"))
      agent.emit(asks("b"))
      yield* logged(id, "asked: Run b?")
      const [a, b] = yield* pendingIds(id)
      assert.isDefined(a)
      assert.isDefined(b)

      // Not the head: answering the last request also sets the state again.
      const first = yield* manager.answerPermission(a, selected("yes"))
      assert.deepStrictEqual(yield* at(id, first.cursor), ["answered: yes"])
      const last = yield* manager.answerPermission(b, { outcome: "cancelled" })
      assert.deepStrictEqual(yield* at(id, last.cursor), ["answered: cancelled"])
      assert.strictEqual((yield* manager.get(id)).headCursor, last.cursor + 1)
    })
  )

  it.effect("renames a session, open or closed, and says so in its log", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id, headCursor } = yield* newSession({ title: "Before" })
      const live = yield* manager
        .updates(id, headCursor)
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }))

      const renamed = yield* manager.rename(id, "After")
      assert.strictEqual(renamed.title, "After")
      // The session it returns has the cursor to wait for.
      assert.strictEqual(renamed.headCursor, headCursor + 1)
      assert.deepStrictEqual(yield* manager.get(id), renamed)
      // The same name again changes nothing.
      assert.deepStrictEqual(yield* manager.rename(id, "After"), renamed)

      yield* manager.close(id)
      const closed = yield* manager.rename(id, "Kept for the record")
      assert.strictEqual(closed.title, "Kept for the record")
      assert.isDefined(closed.closedAt)

      // Those who follow the session are told as it happens.
      const [first] = yield* Fiber.join(live)
      assert.deepStrictEqual(first, {
        cursor: renamed.headCursor,
        timestamp: renamed.updatedAt,
        update: { sessionUpdate: "session_info_update", title: "After" }
      })
      const titles = (yield* manager.readUpdates(id, { limit: 100 })).updates.flatMap(
        ({ update }) =>
          update.sessionUpdate === "session_info_update" && update.title !== undefined
            ? [update.title]
            : []
      )
      assert.deepStrictEqual(titles, ["After", "Kept for the record"])
    })
  )

  it.effect("keeps the old name when the new one cannot be stored", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const session = yield* newSession({ title: "Before" })
      yield* refuse("INSERT ON session_updates")
      assert.strictEqual(
        (yield* Effect.flip(manager.rename(session.id, "After")))._tag,
        "StoreError"
      )
      yield* allow
      assert.deepStrictEqual(yield* manager.get(session.id), session)
    })
  )
})

const question = (id: string, answers: QuestionOutcome[] = []): DriverEvent => ({
  type: "question_requested",
  toolCallId: ToolCallId.make(id),
  questions: [
    {
      question: "Which?",
      header: "Example",
      options: [{ label: "One", description: "First" }],
      multiSelect: false,
      allowOther: true
    }
  ],
  answer: (outcome) =>
    Effect.sync(() => {
      answers.push(outcome)
    })
})

layer(TestManager, { buildPerTest: true })("SessionActors: questions", (it) => {
  it.effect("waits on both kinds, and delivers only the answer that won", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answers: QuestionOutcome[] = []
      agent.emit(question("one", answers))
      agent.emit(asks("command"))
      agent.emit(question("two", answers))
      yield* logged(id, "question_request", 2)
      const [one, two] = (yield* manager.listPendingQuestions(id)).requests
      const [command] = yield* pendingIds(id)
      assert.isDefined(one)
      assert.isDefined(two)
      assert.isDefined(command)
      const wrong = manager.answerQuestion(one.id, {
        outcome: "answered",
        answers: [{ selected: [1] }]
      })
      assert.strictEqual((yield* Effect.flip(wrong))._tag, "InvalidQuestionAnswer")
      assert.deepStrictEqual(answers, [])
      const results = yield* interleaved(
        ["A", "B"].map((other) =>
          Effect.result(
            manager.answerQuestion(one.id, {
              outcome: "answered",
              answers: [{ selected: [], other }]
            })
          )
        )
      )
      assert.deepStrictEqual(
        results.flatMap((r) => (r._tag === "Failure" ? [r.failure._tag] : [])),
        ["QuestionAlreadyAnswered"]
      )
      const [cursor] = results.flatMap((r) => (r._tag === "Success" ? [r.success.cursor] : []))
      const found = (yield* manager.readUpdates(id, { limit: 100 })).updates.find(
        (e) => e.cursor === cursor
      )
      assert.lengthOf(answers, 1)
      assert.isDefined(answers[0])
      assert.deepStrictEqual(found?.update, {
        sessionUpdate: "question_resolved",
        requestId: one.id,
        outcome: answers[0]
      })
      yield* manager.answerPermission(command, selected("yes"))
      assert.strictEqual((yield* manager.get(id)).state, "requires_action")
      agent.emit({ type: "question_withdrawn", toolCallId: two.toolCallId })
      yield* logged(id, "running", 2)
      assert.deepStrictEqual((yield* manager.listPendingQuestions(id)).requests, [])
      assert.lengthOf(answers, 1)
      assert.strictEqual(
        (yield* Effect.flip(manager.answerQuestion(two.id, { outcome: "cancelled" })))._tag,
        "QuestionAlreadyAnswered"
      )
      assert.deepStrictEqual((yield* transcript(id)).slice(2), [
        "question_request",
        "requires_action",
        "asked: Run command?",
        "question_request",
        "question_resolved",
        "answered: yes",
        "question_resolved",
        "running"
      ])
    })
  )

  for (const stop of ["cancel", "close", "end"] as const)
    it.effect(`cancels questions on ${stop}`, () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const { id } = yield* newSession()
        const agent = yield* startTurn(id)
        const answers: QuestionOutcome[] = []
        agent.emit(asks("one"))
        agent.emit(question("two", answers))
        yield* logged(id, "question_request")
        if (stop === "end") {
          agent.emit(ended)
          yield* logged(id, "idle: end_turn")
        } else yield* manager[stop](id)
        assert.deepStrictEqual(answers, [{ outcome: "cancelled" }])
        assert.deepStrictEqual((yield* manager.listPendingQuestions(id)).requests, [])
        assert.strictEqual((yield* manager.get(id)).state, "idle")
      })
    )
})

layer(TestManager, { buildPerTest: true })("SessionActors: permissions", (it) => {
  it.effect("needs an action while a request is pending, and runs on once all are answered", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      agent.emit(asks("b", answers))
      yield* logged(id, "asked: Run b?")
      const [a, b] = yield* pendingIds(id)
      assert.isDefined(a)
      assert.isDefined(b)
      assert.strictEqual((yield* manager.get(id)).state, "requires_action")

      const wrong = manager.answerPermission(a, selected("maybe"))
      assert.strictEqual((yield* Effect.flip(wrong))._tag, "InvalidPermissionOption")
      yield* manager.answerPermission(b, selected("no"))
      assert.strictEqual((yield* manager.get(id)).state, "requires_action")
      yield* manager.answerPermission(a, selected("yes"))
      assert.strictEqual((yield* manager.get(id)).state, "running")

      assert.deepStrictEqual(answers, [selected("no"), selected("yes")])
      assert.deepStrictEqual(yield* transcript(id), [
        "user: go",
        "running",
        "asked: Run a?",
        "requires_action",
        "asked: Run b?",
        "answered: no",
        "answered: yes",
        "running"
      ])
    })
  )

  it.effect("lets one of two clients answer", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      yield* logged(id, "requires_action")
      const [request] = yield* pendingIds(id)
      assert.isDefined(request)

      const results = yield* interleaved(
        ["yes", "no"].map((option) =>
          Effect.result(manager.answerPermission(request, selected(option)))
        )
      )

      const failures = results.flatMap((result) =>
        result._tag === "Failure" ? [result.failure._tag] : []
      )
      assert.deepStrictEqual(failures, ["PermissionAlreadyAnswered"])
      assert.strictEqual(answers.length, 1)
      assert.strictEqual(
        (yield* transcript(id)).filter((line) => line.startsWith("answered")).length,
        1
      )
    })
  )

  it.effect("delivers an answer whose caller goes away", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      for (let steps = 0; steps < 80; steps++) {
        const answers: PermissionOutcome[] = []
        agent.emit(asks(`tool_${steps}`, answers))
        yield* logged(id, `asked: Run tool_${steps}?`)
        yield* logged(id, "requires_action", steps + 1)
        const [request] = yield* pendingIds(id)
        assert.isDefined(request)
        const caller = yield* manager
          .answerPermission(request, selected("yes"))
          .pipe(
            Effect.provideService(References.MaxOpsBeforeYield, 1),
            Effect.forkChild({ startImmediately: true })
          )
        yield* after(steps, Fiber.interrupt(caller))
        // Stored and delivered, or neither.
        assert.strictEqual(answers.length, 1 - (yield* pendingIds(id)).length)
        if (answers.length === 0) yield* manager.answerPermission(request, selected("yes"))
      }
    })
  )

  it.effect("withdraws a request the agent no longer needs answered", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      yield* logged(id, "requires_action")
      const [request] = yield* pendingIds(id)
      assert.isDefined(request)
      agent.emit({ type: "permission_withdrawn", toolCallId: ToolCallId.make("a") })
      yield* logged(id, "running", 2)

      assert.deepStrictEqual((yield* transcript(id)).slice(-2), ["answered: cancelled", "running"])
      const late = manager.answerPermission(request, selected("yes"))
      assert.strictEqual((yield* Effect.flip(late))._tag, "PermissionAlreadyAnswered")
      assert.deepStrictEqual(answers, [])
    })
  )

  it.effect("cancels what is pending when the turn ends, and declines what comes outside one", () =>
    Effect.gen(function* () {
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      agent.emit(asks("b", answers))
      agent.emit(says("bye"))
      yield* logged(id, "agent: bye")

      assert.deepStrictEqual(answers, [{ outcome: "cancelled" }, { outcome: "cancelled" }])
      assert.deepStrictEqual((yield* transcript(id)).slice(2), [
        "asked: Run a?",
        "requires_action",
        "answered: cancelled",
        "idle: end_turn",
        "agent: bye"
      ])
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: cancel", (it) => {
  it.effect("stops the turn, cancels its requests and drops the prompts behind it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      yield* logged(id, "requires_action")
      yield* manager.prompt(id, text("two"))

      yield* manager.cancel(id)

      const lines = [
        "user: one",
        "running",
        "asked: Run a?",
        "requires_action",
        "user: two",
        stoppedNotice,
        "answered: cancelled",
        "running",
        "idle: cancelled"
      ]
      assert.deepStrictEqual(yield* transcript(id), lines)
      assert.deepStrictEqual(answers, [{ outcome: "cancelled" }])
      assert.strictEqual(agent.interrupts, 1)
      yield* quiet
      // The held prompt does not follow, and there is nothing left to cancel.
      assert.strictEqual(agent.turns.length, 1)
      yield* manager.cancel(id)
      assert.deepStrictEqual(yield* transcript(id), lines)

      // The same process runs the next one.
      yield* manager.prompt(id, text("three"))
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("three"))
      assert.strictEqual(driver.opens.length, 1)
    })
  )

  it.effect("ends the process of an agent that does not stop", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      driver.ignoreInterrupt = true

      const cancel = yield* Effect.forkChild(manager.cancel(id), { startImmediately: true })
      yield* TestClock.adjust("9 seconds")
      assert.isFalse(agent.closed)
      // What it still does belongs in the transcript. What it asks is declined.
      const answers: PermissionOutcome[] = []
      agent.emit(says("still here"))
      agent.emit(asks("a", answers))
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(cancel)

      assert.isTrue(agent.closed)
      assert.deepStrictEqual(answers, [{ outcome: "cancelled" }])
      assert.deepStrictEqual(yield* transcript(id), [
        "user: one",
        "running",
        "agent: still here",
        "idle: cancelled"
      ])
      const next = yield* startTurn(id, "two")
      assert.strictEqual(next.options.nativeSessionId, "native_1")
      assert.isFalse(driver.overlapped)
    })
  )

  it.effect("is not held up by an agent that never accepted the turn", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      driver.holdStartTurn = Effect.never
      const agent = yield* startTurn(id)
      const cancel = yield* Effect.forkChild(manager.cancel(id), { startImmediately: true })
      yield* TestClock.adjust("10 seconds")
      yield* Fiber.join(cancel)
      assert.isTrue(agent.closed)
      assert.deepStrictEqual((yield* transcript(id)).slice(1), ["running", "idle: cancelled"])
    })
  )

  it.effect("drops the prompts of an agent that is still starting", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)
      yield* manager.prompt(id, text("one"))
      yield* driver.nextOpen
      yield* manager.cancel(id)
      yield* Deferred.succeed(open, undefined)
      const agent = yield* driver.nextSession
      yield* quiet
      assert.strictEqual(agent.turns.length, 0)
      assert.deepStrictEqual(yield* transcript(id), ["user: one", stoppedNotice])
    })
  )

  it.effect("goes on when its caller goes away", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      driver.ignoreInterrupt = true
      const cancel = yield* Effect.forkChild(manager.cancel(id), { startImmediately: true })
      yield* quiet
      yield* Fiber.interrupt(cancel)
      yield* TestClock.adjust("10 seconds")
      yield* logged(id, "idle: cancelled")
      assert.isTrue(agent.closed)
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: close", (it) => {
  it.effect("stops the turn, ends the process and runs none of the prompts behind it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const projects = yield* ProjectStore
      const { id, projectId } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      yield* logged(id, "requires_action")
      yield* manager.prompt(id, text("two"), "key-2")

      // Two clients close it at once, and get the same closed session.
      const [closed, again] = yield* Effect.all([manager.close(id), manager.close(id)], {
        concurrency: "unbounded"
      })

      assert.isDefined(closed.closedAt)
      assert.deepStrictEqual(again, closed)
      assert.deepStrictEqual(yield* manager.close(id), closed)
      assert.isTrue(agent.closed)
      assert.strictEqual(agent.turns.length, 1)
      assert.deepStrictEqual(answers, [{ outcome: "cancelled" }])
      assert.deepStrictEqual((yield* transcript(id)).slice(4), [
        "user: two",
        stoppedNotice,
        "answered: cancelled",
        "running",
        "idle: cancelled",
        "closed"
      ])

      for (const attempt of [
        Effect.flip(manager.prompt(id, text("three"))),
        Effect.flip(manager.cancel(id)),
        Effect.flip(manager.setConfig(id, "mode", "plan"))
      ]) {
        assert.strictEqual((yield* attempt)._tag, "SessionClosed")
      }
      yield* manager.prompt(id, text("two"), "key-2")
      yield* projects.remove(projectId)
    })
  )

  it.effect("refuses a prompt that arrives while it closes", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      driver.ignoreInterrupt = true
      const close = yield* Effect.forkChild(manager.close(id), { startImmediately: true })
      yield* quiet
      assert.strictEqual(
        (yield* Effect.flip(manager.prompt(id, text("late"))))._tag,
        "SessionClosed"
      )
      yield* TestClock.adjust("10 seconds")
      yield* Fiber.join(close)
      assert.isTrue(agent.closed)
      assert.strictEqual(driver.opens.length, 1)
      assert.deepStrictEqual(yield* transcript(id), [
        "user: go",
        "running",
        "idle: cancelled",
        "closed"
      ])
    })
  )

  it.effect("stops an agent that is still starting", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      driver.holdOpen = Effect.never
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* manager.close(id)
      assert.strictEqual(driver.sessions.length, 0)
      assert.deepStrictEqual(yield* transcript(id), ["user: hello", stoppedNotice, "closed"])
    })
  )

  it.effect("goes on when its caller goes away", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const caller = yield* Effect.forkChild(manager.close(id), { startImmediately: true })
      yield* Fiber.interrupt(caller)
      yield* logged(id, "closed")
      assert.isTrue(agent.closed)
    })
  )

  it.effect("leaves a session that could not be closed open and working", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      yield* manager.prompt(id, text("held"))
      yield* refuse("UPDATE OF closed_at ON sessions")
      assert.strictEqual((yield* Effect.flip(manager.close(id)))._tag, "StoreError")
      yield* allow
      assert.isTrue(agent.closed)
      yield* quiet
      // The held prompt was dropped, and stays so.
      assert.strictEqual(driver.opens.length, 1)

      const next = yield* startTurn(id, "more")
      assert.strictEqual(next.turns.length, 1)
      assert.isDefined((yield* manager.close(id)).closedAt)
    })
  )

  it.effect("closes a session whose record cannot be read", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const projects = yield* ProjectStore
      const sql = yield* SqlClient.SqlClient
      const { id, projectId } = yield* newSession()
      const agent = yield* startTurn(id)
      yield* manager.prompt(id, text("held"))
      yield* sql`UPDATE sessions SET config = '' WHERE id = ${id}`

      assert.strictEqual((yield* Effect.flip(manager.close(id)))._tag, "StoreError")

      assert.isTrue(agent.closed)
      assert.strictEqual(agent.turns.length, 1)
      assert.strictEqual((yield* transcript(id)).at(-1), "closed")
      yield* projects.remove(projectId)
    })
  )

  it.effect("ends what is left of a session before it is closed", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      yield* manager.close((yield* newSession()).id)
      assert.lengthOf(driver.leftovers, 0)
      yield* startTurn(id)
      yield* manager.close(id)
      assert.lengthOf(driver.leftovers, 2)
      // Nothing is left to try.
      yield* manager.close(id)
      assert.lengthOf(driver.leftovers, 2)
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: a newer version's checkout", (it) => {
  it.effect("runs no agent there, and keeps the prompt", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const sql = yield* SqlClient.SqlClient
      const { id } = yield* newSession()
      const checkout = JSON.stringify({ type: "container", path: "/repo", image: "node" })
      yield* sql`UPDATE sessions SET checkout = ${checkout} WHERE id = ${id}`

      yield* manager.prompt(id, text("go"))
      yield* logged(id, "error: Claude could not start")
      assert.lengthOf(driver.opens, 0)

      yield* sql`UPDATE sessions SET checkout = ${JSON.stringify({ type: "shared", path: "/repo" })} WHERE id = ${id}`
      yield* manager.setConfig(id, "model", "opus")
      const agent = yield* driver.nextSession
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("go"))
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: idle shutdown", (it) => {
  it.effect("ends an idle agent, and resumes it for the next prompt", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      const lines = yield* transcript(id)

      yield* TestClock.adjust("599 seconds")
      assert.isFalse(agent.closed)
      yield* TestClock.adjust("1 second")
      assert.isTrue(agent.closed)
      assert.isUndefined((yield* manager.get(id)).closedAt)
      // Nothing the user needs to know of.
      assert.deepStrictEqual(yield* transcript(id), lines)

      yield* TestClock.adjust("1 hour")
      assert.strictEqual(driver.opens.length, 1)
      const next = yield* startTurn(id, "two")
      assert.strictEqual(next.options.nativeSessionId, "native_1")
      assert.isUndefined(next.turns[0]?.context)
    })
  )

  it.effect("leaves an agent alone that is at work, or waits for the user", () =>
    Effect.gen(function* () {
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      yield* TestClock.adjust("3 hours")
      agent.emit(asks("a"))
      yield* logged(id, "requires_action")
      yield* TestClock.adjust("3 hours")
      assert.isFalse(agent.closed)
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      yield* TestClock.adjust("10 minutes")
      assert.isTrue(agent.closed)
    })
  )

  it.effect("waits for the old process to be gone before it starts another", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      const gone = yield* Deferred.make<void>()
      driver.holdClose = Deferred.await(gone)
      yield* TestClock.adjust("10 minutes")
      yield* manager.prompt(id, text("two"))
      yield* quiet
      assert.strictEqual(driver.opens.length, 1)

      yield* Deferred.succeed(gone, undefined)
      yield* (yield* driver.nextSession).nextTurn
      assert.isFalse(driver.overlapped)
    })
  )

  it.effect("takes the time from the environment, ten minutes by default", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* idleTimeout({}), 10)
      assert.strictEqual(yield* idleTimeout({ KUNKODO_AGENT_IDLE_TIMEOUT: "90 seconds" }), 1.5)
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: the agent exits", (it) => {
  it.effect("ends the turn with an error, and resumes the agent for the next prompt", () =>
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      const answers: PermissionOutcome[] = []
      agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      agent.emit(asks("a", answers))
      agent.emit(says("last words"))
      yield* agent.exit
      yield* logged(id, "idle: error")

      assert.deepStrictEqual((yield* transcript(id)).slice(2), [
        "asked: Run a?",
        "requires_action",
        "agent: last words",
        "answered: cancelled",
        "idle: error"
      ])
      yield* TestClock.adjust("1 hour")
      assert.strictEqual(driver.opens.length, 1)
      const next = yield* startTurn(id, "two")
      assert.strictEqual(next.options.nativeSessionId, "native_1")
    })
  )

  it.effect("goes on to the prompts behind the turn it was in", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      yield* manager.prompt(id, text("two"))
      yield* agent.exit
      assert.deepStrictEqual((yield* (yield* driver.nextSession).nextTurn).prompt, text("two"))
    })
  )

  it.effect("says nothing of an exit between turns", () =>
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit(ended)
      yield* agent.exit
      yield* logged(id, "idle: end_turn")
      yield* quiet
      assert.deepStrictEqual(yield* transcript(id), ["user: one", "running", "idle: end_turn"])
      assert.strictEqual(driver.opens.length, 1)
      yield* startTurn(id, "two")
    })
  )

  it.effect("starts afresh when the agent lost the session, and tells user and agent", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const first = yield* startTurn(id, "one")
      first.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      yield* first.exit
      yield* logged(id, "idle: error")

      // A failure that may pass keeps the id.
      driver.failOpen = new AgentError({ agent: "claude", message: "Try later" })
      yield* manager.prompt(id, text("two"))
      yield* logged(id, couldNotStart)
      driver.failOpen = new AgentSessionLost()
      const second = yield* startTurn(id, "three")

      assert.deepStrictEqual(
        driver.opens.map((options) => options.nativeSessionId),
        [undefined, "native_1", "native_1", undefined]
      )
      // Each of them after a clean-up, since a failed one may leave a process.
      assert.deepStrictEqual(
        driver.leftovers.map(({ opens }) => opens),
        [0, 1, 2, 3]
      )
      assert.match(second.turns[0]?.context ?? "", /could not be resumed/)
      assert.deepStrictEqual((yield* transcript(id)).slice(-2), [
        "warning: The agent no longer remembers this session",
        "running"
      ])
      second.emit({ type: "native_session_id", nativeSessionId: "native_2" })
      second.emit(ended)
      assert.isUndefined((yield* second.nextTurn).context)
      yield* second.exit
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: config", (it) => {
  it.effect("stores a change while no agent runs, and opens the agent with it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()

      const changed = yield* manager.setConfig(id, "mode", "plan")
      assert.deepStrictEqual(changed.config, { mode: "plan" })
      // Setting it again changes nothing.
      assert.deepStrictEqual(yield* manager.setConfig(id, "mode", "plan"), changed)
      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "yolo" })
      const refused = yield* Effect.flip(manager.setConfig(id, "mode", "yolo"))
      assert.strictEqual(refused._tag, "InvalidConfigOption")

      assert.deepStrictEqual(yield* transcript(id), ["config: default, plan"])
      assert.strictEqual(driver.opens.length, 0)
      assert.deepStrictEqual((yield* startTurn(id)).options.config, { mode: "plan" })
    })
  )

  it.effect("gives a change to the agent during a turn, unless the agent refuses it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      yield* manager.setConfig(id, "model", "opus")
      assert.deepStrictEqual(agent.config, { model: "opus", mode: "default" })

      driver.failSetConfig = new InvalidConfigOption({ configId: "model", value: "gone" })
      const refused = yield* Effect.flip(manager.setConfig(id, "model", "gone"))
      assert.strictEqual(refused._tag, "InvalidConfigOption")
      assert.deepStrictEqual((yield* manager.get(id)).config, { model: "opus", mode: "default" })
      assert.deepStrictEqual((yield* transcript(id)).slice(2), ["config: opus, default"])
    })
  )

  it.effect("has the agent take, before its first turn, a change made while it started", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* manager.setConfig(id, "mode", "plan")
      yield* Deferred.succeed(open, undefined)
      const agent = yield* driver.nextSession
      yield* agent.nextTurn
      assert.strictEqual(agent.options.config.mode, "default")
      assert.strictEqual(agent.config.mode, "plan")
    })
  )

  it.effect("keeps the model the agent started on, and gives it to its next process", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      // Created without a model: the agent picks its own, and says which.
      assert.strictEqual(agent.options.config.model, undefined)
      agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      agent.emit({ type: "config_changed", config: { model: "opus-5.5", mode: "default" } })
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      assert.strictEqual((yield* manager.get(id)).config.model, "opus-5.5")
      // Idle long enough, the process ends; the next prompt starts another.
      yield* TestClock.adjust("10 minutes")
      assert.isTrue(agent.closed)
      const next = yield* startTurn(id, "two")
      assert.strictEqual(next.options.nativeSessionId, "native_1")
      assert.strictEqual(next.options.config.model, "opus-5.5")
    })
  )

  it.effect("records a change the agent made itself", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      agent.emit({ type: "config_changed", config: { model: "opus-5.5", mode: "default" } })
      agent.emit({ type: "config_changed", config: { model: "opus-5.5", mode: "default" } })
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      assert.deepStrictEqual((yield* manager.get(id)).config, {
        model: "opus-5.5",
        mode: "default"
      })
      assert.deepStrictEqual((yield* transcript(id)).slice(2), [
        "config: opus-5.5, default",
        "idle: end_turn"
      ])
    })
  )
})

layer(TestManager, { buildPerTest: true })(
  "SessionActors: prompts that could not be dropped",
  (it) => {
    const stopFails = Effect.fnUntraced(function* (how: "cancel" | "close") {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      yield* manager.prompt(id, text("two"), "key-2")
      yield* refuse("UPDATE OF dropped_at ON prompts")
      assert.strictEqual((yield* Effect.flip(manager[how](id)))._tag, "StoreError")
      yield* logged(id, "idle: cancelled")
      yield* allow
      // The turn has stopped all the same.
      assert.strictEqual(agent.interrupts, 1)
      assert.deepStrictEqual((yield* transcript(id)).slice(3), [
        "error: The waiting prompts could not be dropped",
        "idle: cancelled"
      ])

      // Nothing but a new prompt lets them run.
      yield* manager.prompt(id, text("two"), "key-2")
      yield* manager.setConfig(id, "mode", "plan")
      yield* TestClock.adjust("1 hour")
      assert.strictEqual(agent.turns.length, 1)
      assert.strictEqual((yield* FakeDriver).opens.length, 1)
      return id
    })

    for (const how of ["cancel", "close"] as const) {
      it.effect(`holds them after a failed ${how}, until they are dropped after all`, () =>
        Effect.gen(function* () {
          const manager = yield* SessionManager
          const driver = yield* FakeDriver
          const id = yield* stopFails(how)
          yield* manager.cancel(id)
          assert.strictEqual((yield* transcript(id)).at(-1), stoppedNotice)
          assert.deepStrictEqual((yield* startTurn(id, "three")).turns[0]?.prompt, text("three"))
          assert.strictEqual(driver.opens.length, 2)
          assert.isDefined((yield* manager.close(id)).closedAt)
        })
      )

      it.effect(`holds them after a failed ${how}, until the user sends another`, () =>
        Effect.gen(function* () {
          const id = yield* stopFails(how)
          const agent = yield* startTurn(id, "three")
          agent.emit(ended)
          yield* agent.nextTurn
          assert.deepStrictEqual(
            agent.turns.map(({ prompt }) => prompt),
            [text("two"), text("three")]
          )
        })
      )
    }

    const dispute = {
      type: "decision_disputed",
      workstreamId: WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc"),
      decisionId: EntryId.make("01a28d6d-51b4-7691-9683-0000000000aa"),
      author: { type: "person", name: "Engineer" },
      reason: "Consider the review."
    } as const

    it.effect("keeps them held when an event arrives, until the user sends another", () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const id = yield* stopFails("cancel")
        const event = yield* manager.sendEvent(id, dispute, "event-1")
        yield* TestClock.adjust("1 hour")
        assert.strictEqual(driver.opens.length, 1)

        const agent = yield* startTurn(id, "three")
        agent.emit(ended)
        yield* agent.nextTurn
        agent.emit(ended)
        yield* agent.nextTurn
        assert.deepStrictEqual(
          agent.turns.map(({ messageId, prompt }) =>
            messageId === event.messageId ? "event" : prompt
          ),
          [text("two"), "event", text("three")]
        )
      })
    )

    it.effect("runs a held event once a retried cancel drops the user's prompts", () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const id = yield* stopFails("cancel")
        const event = yield* manager.sendEvent(id, dispute, "event-1")
        yield* manager.cancel(id)
        const agent = yield* driver.nextSession
        assert.strictEqual((yield* agent.nextTurn).messageId, event.messageId)
        agent.emit(ended)
        yield* logged(id, "idle: end_turn")
        yield* quiet
        assert.strictEqual(agent.turns.length, 1)
      })
    )
  }
)

layer(TestManager, { buildPerTest: true })("SessionActors: the config in effect", (it) => {
  it.effect("stores what the agent took, and says so when that is not what was asked", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      driver.takeConfig = (config) => ({ ...config, mode: "plan" })

      const session = yield* manager.setConfig(id, "mode", "auto")
      assert.deepStrictEqual(session, yield* manager.get(id))
      assert.strictEqual(session.config.mode, "plan")
      assert.deepStrictEqual((yield* transcript(id)).slice(2), [
        "config: default, plan",
        "warning: Claude did not accept the change"
      ])
      // The modes by the names the engineer sees, as the drivers name them.
      const { updates } = yield* manager.readUpdates(id, { limit: 100 })
      assert.deepStrictEqual(updates.at(-1)?.update, {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Claude did not accept the change",
        description:
          'Asked for mode "Auto" and model "default", it is using mode "Plan" and model "default".'
      })
      agent.emit(ended)
      yield* agent.exit
      yield* logged(id, "idle: end_turn")
      assert.strictEqual((yield* startTurn(id)).options.config.mode, "plan")
    })
  )

  it.effect("ends on the agent's last word, however far behind the log is", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const behind = Effect.sync(() => {
        for (let i = 0; i < 200; i++) agent.emit(says("more"))
      })

      // Sent before the agent took the user's choice, and read after it.
      driver.holdSetConfig = Effect.andThen(
        behind,
        Effect.sync(() => agent.emit({ type: "config_changed", config: { mode: "acceptEdits" } }))
      )
      yield* manager.setConfig(id, "mode", "plan")
      agent.emit(says("first mark"))
      yield* logged(id, "agent: first mark")
      assert.strictEqual((yield* manager.get(id)).config.mode, "plan")
      assert.notInclude(yield* transcript(id), "config: default, acceptEdits")

      // Sent after it: the agent left the mode by itself.
      driver.holdSetConfig = behind
      yield* manager.setConfig(id, "mode", "dontAsk")
      agent.emit({ type: "config_changed", config: { mode: "default" } })
      agent.emit(says("second mark"))
      yield* logged(id, "agent: second mark")
      assert.strictEqual((yield* manager.get(id)).config.mode, "default")
    })
  )

  it.effect("fails a change the agent does not answer, and stores it if it lands after all", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answer = yield* Deferred.make<void>()
      driver.holdSetConfig = Deferred.await(answer)
      const change = yield* Effect.forkChild(Effect.flip(manager.setConfig(id, "mode", "plan")), {
        startImmediately: true
      })
      yield* TestClock.adjust("10 seconds")
      assert.strictEqual((yield* Fiber.join(change))._tag, "AgentError")
      assert.strictEqual((yield* manager.get(id)).config.mode, "default")

      yield* Deferred.succeed(answer, undefined)
      yield* logged(id, "config: default, plan")
      assert.strictEqual(agent.config.mode, "plan")
    })
  )

  it.effect("keeps apart two changes around the agent's start", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* manager.setConfig(id, "mode", "plan")

      // The agent is slow to take the first, and says what it started with.
      const first = yield* Deferred.make<void>()
      driver.holdSetConfig = Deferred.await(first)
      yield* Deferred.succeed(open, undefined)
      const agent = yield* driver.nextSession
      agent.emit({ type: "config_changed", config: { model: "haiku", mode: "default" } })
      yield* quiet
      assert.strictEqual((yield* manager.get(id)).config.mode, "plan")
      // Only the first is slow. The second waits for it, or it would be undone.
      delete driver.holdSetConfig
      const second = yield* Effect.forkChild(manager.setConfig(id, "model", "opus"), {
        startImmediately: true
      })
      yield* quiet
      yield* Deferred.succeed(first, undefined)
      yield* Fiber.join(second)
      yield* agent.nextTurn

      assert.deepStrictEqual(agent.config, { model: "opus", mode: "plan" })
      assert.deepStrictEqual((yield* manager.get(id)).config, { model: "opus", mode: "plan" })
      assert.strictEqual(agent.given.length, 2)
    })
  )

  it.effect("starts again at once when the config changed while the agent failed to start", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession({ model: "gone" })
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)
      driver.failOpen = new AgentError({ agent: "claude", message: "No such model" })
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* manager.setConfig(id, "model", "opus")
      yield* Deferred.succeed(open, undefined)

      yield* (yield* driver.nextSession).nextTurn
      assert.deepStrictEqual(
        driver.opens.map(({ config }) => config.model),
        ["gone", "opus"]
      )
      assert.notInclude(yield* transcript(id), couldNotStart)
    })
  )

  it.effect("does not ask an agent that is being ended", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const gone = yield* Deferred.make<void>()
      driver.holdClose = Deferred.await(gone)
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      yield* TestClock.adjust("10 minutes")
      assert.isFalse(agent.closed)
      assert.strictEqual((yield* manager.setConfig(id, "mode", "plan")).config.mode, "plan")
      assert.strictEqual(agent.given.length, 0)
      yield* Deferred.succeed(gone, undefined)
      assert.strictEqual((yield* startTurn(id)).options.config.mode, "plan")
    })
  )
})

layer(TestManager, { buildPerTest: true })("SessionActors: a retired process", (it) => {
  it.effect("lets the turn end, and runs each waiting prompt once on a new process", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
      yield* retireOnChange(driver)
      yield* manager.setConfig(id, "mode", "plan")
      yield* manager.prompt(id, text("two"))
      yield* manager.prompt(id, text("three"))
      yield* quiet
      assert.isFalse(agent.closed)
      const gone = yield* Deferred.make<void>()
      driver.holdClose = Deferred.await(gone)
      agent.emit(says("still here"))
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      yield* quiet
      // The old process has to be gone before anything is done about a new one.
      assert.strictEqual(driver.opens.length, 1)
      assert.strictEqual(driver.leftovers.length, 1)

      yield* Deferred.succeed(gone, undefined)
      const next = yield* driver.nextSession
      yield* next.nextTurn
      assert.deepStrictEqual(driver.leftovers.at(-1), { sessionId: id, opens: 1 })
      assert.strictEqual(next.options.nativeSessionId, "native_1")
      assert.strictEqual(next.options.config.mode, "plan")
      next.emit(ended)
      yield* next.nextTurn
      next.emit(ended)
      yield* logged(id, "idle: end_turn", 3)
      assert.deepStrictEqual(
        [...agent.turns, ...next.turns].map(({ prompt }) => prompt),
        [text("one"), text("two"), text("three")]
      )
      assert.isTrue(next.turns.every(({ context }) => context === undefined))
      assert.isFalse(driver.overlapped)
      // Nothing of it is the user's concern.
      assert.deepStrictEqual(yield* transcript(id), [
        "user: one",
        "running",
        "config: default, plan",
        "user: two",
        "user: three",
        "agent: still here",
        "idle: end_turn",
        "running",
        "idle: end_turn",
        "running",
        "idle: end_turn"
      ])
    })
  )

  it.effect("is ended at once when idle, with all it said stored, and not replaced yet", () =>
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      yield* quiet
      agent.emit(says("one more thing"))
      agent.emit({ type: "retired" })
      yield* quiet
      assert.isTrue(agent.closed)
      assert.deepStrictEqual((yield* transcript(id)).slice(3), ["agent: one more thing"])
      assert.strictEqual(driver.opens.length, 1)
      const next = yield* startTurn(id, "two")
      assert.strictEqual(driver.opens.length, 2)

      // Also when it all comes with the end of a turn.
      next.emit(ended)
      for (const word of ["a", "b", "c"]) next.emit(says(word))
      next.emit({ type: "retired" })
      yield* quiet
      assert.isTrue(next.closed)
      assert.deepStrictEqual((yield* transcript(id)).slice(-4), [
        "idle: end_turn",
        "agent: a",
        "agent: b",
        "agent: c"
      ])
    })
  )

  it.effect("gets no waiting prompt when it is given up at the end of a turn", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      yield* manager.prompt(id, text("two"))
      // The end of the turn is there before the failure of the process is.
      agent.emit({ type: "retired" })
      agent.emit({
        type: "turn_ended",
        stopReason: "error",
        error: { code: 1, message: "Given up" }
      })
      yield* quiet
      yield* agent.exit
      const next = yield* driver.nextSession
      assert.deepStrictEqual((yield* next.nextTurn).prompt, text("two"))
      assert.strictEqual(agent.turns.length, 1)
      next.emit(ended)
      yield* logged(id, "idle: end_turn")
      assert.strictEqual(next.turns.length, 1)
    })
  )

  it.effect("is replaced before the first turn, too", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)
      yield* retireOnChange(driver)
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* manager.setConfig(id, "mode", "plan")
      yield* Deferred.succeed(open, undefined)
      const first = yield* driver.nextSession
      const next = yield* driver.nextSession
      yield* next.nextTurn
      assert.deepStrictEqual(first.turns, [])
      assert.strictEqual(next.options.config.mode, "plan")
      assert.deepStrictEqual((yield* transcript(id)).slice(-2), [
        "config: default, plan",
        "running"
      ])
    })
  )

  it.effect("can still be cancelled, closed and given another config during its last turn", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      yield* retireOnChange(driver)
      yield* manager.setConfig(id, "mode", "plan")
      yield* manager.setConfig(id, "model", "opus")
      assert.strictEqual(agent.given.length, 2)
      yield* manager.prompt(id, text("dropped"))
      yield* manager.cancel(id)
      yield* quiet
      assert.isTrue(agent.closed)
      assert.strictEqual(driver.opens.length, 1)
      const next = yield* startTurn(id, "two")
      assert.deepStrictEqual(next.options.config, { mode: "plan", model: "opus" })

      next.emit({ type: "retired" })
      yield* quiet
      yield* manager.close(id)
      assert.isTrue(next.closed)
      assert.strictEqual(next.interrupts, 1)
      yield* quiet
      assert.strictEqual(driver.opens.length, 2)
    })
  )

  it.effect("waits with a prompt for a change that the agent is slow to take", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      const taken = yield* Deferred.make<void>()
      driver.holdSetConfig = Deferred.await(taken)
      yield* retireOnChange(driver)
      const change = yield* Effect.forkChild(manager.setConfig(id, "mode", "plan"), {
        startImmediately: true
      })
      yield* quiet
      yield* manager.prompt(id, text("two"))
      yield* quiet
      assert.notInclude((yield* transcript(id)).slice(3), "running")
      yield* Deferred.succeed(taken, undefined)
      yield* Fiber.join(change)
      yield* (yield* driver.nextSession).nextTurn
      assert.strictEqual(agent.turns.length, 1)
    })
  )

  it.effect("holds no prompt back for a change that the agent never answers", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      agent.emit(ended)
      yield* logged(id, "idle: end_turn")
      driver.holdSetConfig = Effect.never
      const change = yield* Effect.forkChild(Effect.flip(manager.setConfig(id, "mode", "plan")), {
        startImmediately: true
      })
      yield* quiet
      yield* manager.prompt(id, text("two"))
      yield* TestClock.adjust("10 seconds")
      assert.strictEqual((yield* Fiber.join(change))._tag, "AgentError")
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("two"))
    })
  )
})

layer(TestManager, { buildPerTest: true })(
  "SessionActors: a driver that is slow or stuck",
  (it) => {
    it.effect("lets an interrupt finish after the turn has ended, before the next turn", () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const { id } = yield* newSession()
        const agent = yield* startTurn(id, "one")
        const returned = yield* Deferred.make<void>()
        driver.holdInterrupt = Deferred.await(returned)
        yield* manager.cancel(id)
        yield* manager.prompt(id, text("two"))
        yield* quiet
        assert.strictEqual(agent.turns.length, 1)

        yield* Deferred.succeed(returned, undefined)
        assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("two"))
        assert.strictEqual(driver.opens.length, 1)
      })
    )

    it.effect("ends the process when the interrupt never finishes", () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const { id } = yield* newSession()
        const agent = yield* startTurn(id, "one")
        driver.holdInterrupt = Effect.never
        yield* manager.cancel(id)
        yield* TestClock.adjust("10 seconds")
        assert.isTrue(agent.closed)
        assert.deepStrictEqual((yield* startTurn(id, "two")).turns[0]?.prompt, text("two"))
        assert.deepStrictEqual(yield* transcript(id), [
          "user: one",
          "running",
          "idle: cancelled",
          "user: two",
          "running"
        ])
      })
    )

    it.effect("gives up on a prompt the agent does not confirm, and does not send it again", () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const { id } = yield* newSession()
        driver.holdStartTurn = Effect.never
        const agent = yield* startTurn(id, "one")
        yield* manager.prompt(id, text("two"))
        yield* TestClock.adjust("59 seconds")
        assert.isFalse(agent.closed)
        delete driver.holdStartTurn
        yield* TestClock.adjust("1 second")
        yield* logged(id, "idle: error")
        assert.isTrue(agent.closed)
        assert.deepStrictEqual((yield* (yield* driver.nextSession).nextTurn).prompt, text("two"))
      })
    )

    it.effect("cancels and closes without a process that cannot be ended", () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const { id } = yield* newSession()
        yield* startTurn(id)
        driver.ignoreInterrupt = true
        driver.holdClose = Effect.never
        const cancel = yield* Effect.forkChild(manager.cancel(id), { startImmediately: true })
        yield* TestClock.adjust("29 seconds")
        assert.isUndefined(cancel.pollUnsafe())
        yield* TestClock.adjust("1 second")
        yield* Fiber.join(cancel)
        assert.deepStrictEqual((yield* transcript(id)).slice(1), ["running", "idle: cancelled"])

        driver.ignoreInterrupt = false
        yield* startTurn(id)
        const close = yield* Effect.forkChild(manager.close(id), { startImmediately: true })
        yield* quiet
        yield* TestClock.adjust("20 seconds")
        assert.isDefined((yield* Fiber.join(close)).closedAt)
      })
    )

    it.effect(
      "is not held up by calls that cannot be interrupted, and still ends the process",
      () =>
        Effect.gen(function* () {
          const manager = yield* SessionManager
          const driver = yield* FakeDriver
          const never = Effect.uninterruptible(Effect.never)
          const { id } = yield* newSession()
          driver.holdStartTurn = never
          const agent = yield* startTurn(id)
          const cancel = yield* Effect.forkChild(manager.cancel(id), { startImmediately: true })
          yield* TestClock.adjust("30 seconds")
          yield* Fiber.join(cancel)
          assert.isTrue(agent.closed)

          driver.holdOpen = never
          yield* manager.prompt(id, text("two"))
          yield* quiet
          const close = yield* Effect.forkChild(manager.close(id), { startImmediately: true })
          yield* quiet
          yield* TestClock.adjust("20 seconds")
          assert.isDefined((yield* Fiber.join(close)).closedAt)
        })
    )
  }
)

layer(TestManager, { buildPerTest: true })("SessionActors: what went wrong before", (it) => {
  it.effect("says nothing of an agent that could not start once nobody waits for it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const open = yield* Deferred.make<void>()
      driver.holdOpen = Deferred.await(open)
      driver.failOpen = new AgentError({ agent: "claude", message: "Exit code 3." })
      yield* manager.prompt(id, text("hello"))
      yield* driver.nextOpen
      yield* manager.cancel(id)
      yield* Deferred.succeed(open, undefined)
      yield* quiet
      assert.isUndefined(driver.failOpen)
      assert.deepStrictEqual(yield* transcript(id), ["user: hello", stoppedNotice])
    })
  )

  /** A session whose turn has ended, though the store could not be told. */
  const endNotStored = Effect.gen(function* () {
    const { id } = yield* newSession()
    const agent = yield* startTurn(id)
    agent.emit(asks("a"))
    yield* logged(id, "requires_action")
    yield* refuse("INSERT ON session_updates")
    yield* agent.exit
    yield* quiet
    yield* allow
    assert.strictEqual((yield* (yield* SessionManager).get(id)).state, "requires_action")
    return id
  })

  it.effect("settles a turn whose end was not stored, when the user cancels", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const id = yield* endNotStored
      yield* manager.cancel(id)
      assert.deepStrictEqual((yield* transcript(id)).slice(-2), [
        "answered: cancelled",
        "idle: error"
      ])
    })
  )

  it.effect("settles a turn whose end was not stored, when the user closes", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const id = yield* endNotStored
      assert.strictEqual((yield* manager.close(id)).state, "idle")
      assert.deepStrictEqual((yield* transcript(id)).slice(-3), [
        "answered: cancelled",
        "idle: error",
        "closed"
      ])
    })
  )

  it.effect("forgets the requests of a turn whose end was not stored", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const id = yield* endNotStored
      const agent = yield* startTurn(id, "again")
      agent.emit(asks("b"))
      yield* logged(id, "requires_action", 2)
      const [request] = yield* pendingIds(id)
      assert.isDefined(request)
      yield* manager.answerPermission(request, selected("yes"))
      assert.strictEqual((yield* manager.get(id)).state, "running")
    })
  )

  it.effect("does not fail an answer that was stored and given, whatever comes after", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      const answers: PermissionOutcome[] = []
      agent.emit(asks("a", answers))
      yield* logged(id, "requires_action")
      const [request] = yield* pendingIds(id)
      assert.isDefined(request)
      yield* refuse("UPDATE OF state ON sessions")
      yield* manager.answerPermission(request, selected("yes"))
      yield* allow
      assert.deepStrictEqual(answers, [selected("yes")])
    })
  )
})

/**
 * A manager whose own fibers also let others in between any two steps, so that
 * a sweep reaches the windows inside the runner, and not only those in the
 * callers.
 */
const FineGrained = TestManager.pipe(Layer.provide(Layer.succeed(References.MaxOpsBeforeYield, 1)))

const tries = 40

/** The steps at which to start something, so that it meets every part of `self`. */
const sweep = Effect.fnUntraced(function* <E, R>(self: Effect.Effect<unknown, E, R>) {
  const fiber = yield* self.pipe(
    Effect.provideService(References.MaxOpsBeforeYield, 1),
    Effect.forkChild({ startImmediately: true })
  )
  let steps = 0
  while (fiber.pollUnsafe() === undefined) {
    yield* Effect.yieldNow
    steps++
  }
  yield* Fiber.join(fiber)
  // A little further than the end, for what comes after it.
  return Array.from({ length: tries }, (_, i) => Math.round((i * steps * 1.2) / tries))
})

const turnsIn = (driver: FakeDriver["Service"], cwd: string) =>
  driver.sessions.filter(({ options }) => options.cwd === cwd).flatMap(({ turns }) => turns)

layer(FineGrained, { buildPerTest: true })("SessionActors: races", (it) => {
  it.effect(
    "loses no prompt, and strands no session, when a caller goes away at any point",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const other = yield* newSession()
        let accepted = 0
        for (const steps of yield* sweep(manager.prompt(other.id, text("hello")))) {
          const { id, checkout } = yield* newSession()
          const driver = yield* FakeDriver
          const caller = yield* manager
            .prompt(id, text("hello"))
            .pipe(
              Effect.provideService(References.MaxOpsBeforeYield, 1),
              Effect.forkChild({ startImmediately: true })
            )
          yield* after(steps, Fiber.interrupt(caller))
          // Nothing was accepted, or it runs.
          if ((yield* transcript(id)).length === 0) continue
          accepted++
          yield* logged(id, "running")
          while (turnsIn(driver, checkout.path).length === 0) yield* Effect.yieldNow
        }
        // The sweep covers both sides of the commit.
        assert.isAbove(accepted, 0)
        assert.isBelow(accepted, tries)
      }),
    60_000
  )

  it.effect(
    "cancels or drops a prompt, however far it has come",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const other = yield* newSession()
        const seen = new Set<string>()
        for (const steps of yield* sweep(startTurn(other.id))) {
          const { id, checkout } = yield* newSession()
          yield* manager.prompt(id, text("hello"))
          yield* interleaved([after(steps, manager.cancel(id))])

          const lines = yield* transcript(id)
          assert.strictEqual((yield* manager.get(id)).state, "idle", lines.join("\n"))
          const sent = turnsIn(driver, checkout.path).length
          seen.add(`${lines.slice(1).join(", ")} (sent ${sent})`)
          // Whatever the agent was given has been stopped, so this one runs.
          yield* manager.prompt(id, text("next"))
          yield* logged(id, "running", lines.includes("running") ? 2 : 1)
        }
        assert.deepStrictEqual([...seen].toSorted(), [
          `${stoppedNotice} (sent 0)`,
          "running, idle: cancelled (sent 1)"
        ])
        assert.isFalse(driver.overlapped)
      }),
    60_000
  )

  it.effect(
    "closes without a process or a turn left behind, however far the agent had come",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const other = yield* newSession()
        const seen = new Set<string>()
        for (const steps of yield* sweep(startTurn(other.id))) {
          const { id, checkout } = yield* newSession()
          yield* manager.prompt(id, text("hello"))
          yield* manager.prompt(id, text("held"))
          yield* interleaved([after(steps, Effect.asVoid(manager.close(id)))])

          const lines = yield* transcript(id)
          assert.isTrue(
            driver.sessions.every(({ options, closed }) => options.cwd !== checkout.path || closed)
          )
          assert.strictEqual((yield* manager.get(id)).state, "idle")
          seen.add(lines.slice(2).join(", "))
        }
        assert.deepStrictEqual([...seen].toSorted(), [
          "info: 2 waiting prompts were dropped, closed",
          `running, ${stoppedNotice}, idle: cancelled, closed`
        ])
      }),
    60_000
  )

  it.effect(
    "agrees with a turn that ends, and an answer that comes, at the same moment",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const asked = Effect.gen(function* () {
          const { id } = yield* newSession()
          const agent = yield* startTurn(id)
          const answers: PermissionOutcome[] = []
          agent.emit(asks("a", answers))
          yield* logged(id, "requires_action")
          const [request] = yield* pendingIds(id)
          assert.isDefined(request)
          const answer = Effect.exit(manager.answerPermission(request, selected("yes")))
          return { id, agent, answers, answer }
        })
        const seen = new Set<string>()
        const cancels = (yield* sweep((yield* asked).answer)).filter((_, i) => i % 2 === 0)
        const end = cancels.at(-1) ?? 0
        // The cancel sweeps over the other two, which come in either order.
        for (const [answerAt, endAt] of [
          [0, end],
          [end, 0]
        ] as const) {
          for (const cancelAt of cancels) {
            const { id, agent, answers, answer } = yield* asked
            yield* interleaved([
              after(cancelAt * 2, manager.cancel(id)),
              after(answerAt, answer),
              after(
                endAt,
                Effect.sync(() => agent.emit(ended))
              )
            ])
            // The turn may still be ending by itself.
            while ((yield* manager.get(id)).state !== "idle") yield* Effect.yieldNow

            const lines = yield* transcript(id)
            assert.strictEqual(answers.length, 1)
            const given = answers[0]?.outcome === "selected" ? "yes" : "cancelled"
            assert.deepStrictEqual(
              lines.filter((line) => line.startsWith("answered")),
              [`answered: ${given}`]
            )
            const ends = lines.filter((line) => line.startsWith("idle"))
            assert.strictEqual(ends.length, 1, lines.join("\n"))
            assert.strictEqual(lines.at(-1), ends[0])
            seen.add(`${given}, ${ends[0]}`)

            // Still usable, whichever way it went.
            yield* manager.prompt(id, text("next"))
            assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("next"))
          }
        }
        assert.deepStrictEqual([...seen].toSorted(), [
          "cancelled, idle: cancelled",
          "cancelled, idle: end_turn",
          "yes, idle: cancelled",
          "yes, idle: end_turn"
        ])
      }),
    60_000
  )

  it.effect(
    "runs a prompt that arrives as the idle time runs out, exactly once",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const idle = Effect.gen(function* () {
          const session = yield* newSession()
          const agent = yield* startTurn(session.id, "one")
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn")
          // Until the runner waits: the clock moves only for who sleeps.
          yield* Effect.forEach(Array.from({ length: 500 }), () => Effect.yieldNow)
          return { ...session, agent }
        })
        const first = yield* idle
        const shutdown = TestClock.adjust("10 minutes").pipe(
          Effect.andThen(
            Effect.gen(function* () {
              while (!first.agent.closed) yield* Effect.yieldNow
            })
          )
        )
        const ways = new Set<string>()
        for (const steps of yield* sweep(shutdown)) {
          const { id, checkout, agent } = yield* idle
          yield* interleaved([
            TestClock.adjust("10 minutes"),
            after(steps, Effect.asVoid(manager.prompt(id, text("two"))))
          ])
          while (turnsIn(driver, checkout.path).length < 2) yield* Effect.yieldNow
          assert.deepStrictEqual(
            turnsIn(driver, checkout.path).map(({ prompt }) => prompt),
            [text("one"), text("two")]
          )
          assert.isFalse(driver.overlapped)
          const restartedAgent = agent.turns.length === 1
          ways.add(restartedAgent ? "a new process" : "the same process")
          yield* manager.close(id)
          // `startTurn` takes the next process opened, so use up this one.
          if (restartedAgent) yield* driver.nextSession
        }
        // The sweep covers both.
        assert.strictEqual(ways.size, 2)
      }),
    60_000
  )

  it.effect(
    "has agent, store and user agree on a config changed as the agent goes idle",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const idle = Effect.gen(function* () {
          const session = yield* newSession()
          const agent = yield* startTurn(session.id, "one")
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn")
          yield* Effect.forEach(Array.from({ length: 500 }), () => Effect.yieldNow)
          // A jump of ten minutes would also run out the time to answer.
          yield* TestClock.adjust("599 seconds")
          return { ...session, agent }
        })
        const asked = new Set<number>()
        for (const steps of yield* sweep(manager.setConfig((yield* idle).id, "mode", "plan"))) {
          const { id, agent } = yield* idle
          const [, changed] = yield* interleaved<unknown, unknown, never>([
            after(steps, TestClock.adjust("1 second")),
            manager.setConfig(id, "mode", "plan")
          ])
          assert.deepStrictEqual(changed, yield* manager.get(id))
          assert.strictEqual((yield* manager.get(id)).config.mode, "plan")
          while (!agent.closed) yield* Effect.yieldNow
          asked.add(agent.given.length)
          assert.deepStrictEqual((yield* startTurn(id, "two")).options.config, { mode: "plan" })
          yield* manager.close(id)
        }
        // The running agent was given it, or the next one was opened with it.
        assert.deepStrictEqual([...asked].toSorted(), [0, 1])
        assert.isFalse(driver.overlapped)
      }),
    60_000
  )

  it.effect(
    "runs every prompt once, or drops it, around a change that retires the process",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const idle = Effect.gen(function* () {
          const session = yield* newSession()
          const agent = yield* startTurn(session.id, "one")
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn")
          yield* quiet
          return { ...session, agent }
        })
        yield* retireOnChange(driver)
        const { id: other } = yield* idle
        const prompts = yield* sweep(startTurn((yield* newSession()).id))
        const changes = yield* sweep(manager.setConfig(other, "mode", "plan"))
        // Either of the two comes first, by any number of steps.
        const offsets = [
          ...prompts.map((steps) => [steps, 0] as const),
          ...changes.map((steps) => [0, steps] as const)
        ].filter((_, i) => i % 2 === 0)
        const ways = new Set<string>()
        for (const then of ["nothing", "cancel", "close", "another change"] as const) {
          for (const [changeAt, promptAt] of offsets) {
            const { id, checkout, agent } = yield* idle
            yield* interleaved([
              after(
                changeAt,
                manager.setConfig(id, "mode", "plan").pipe(
                  // It may be closed first.
                  Effect.catchTag("SessionClosed", () => Effect.void),
                  Effect.asVoid
                )
              ),
              after(
                promptAt,
                Effect.gen(function* () {
                  yield* manager.prompt(id, text("two"))
                  if (then === "cancel") yield* manager.cancel(id)
                  if (then === "close") yield* manager.close(id)
                  if (then === "another change") yield* manager.setConfig(id, "model", "opus")
                })
              )
            ])
            if (then === "nothing" || then === "another change") {
              while (turnsIn(driver, checkout.path).length < 2) yield* Effect.yieldNow
            }
            yield* quiet
            const ran = turnsIn(driver, checkout.path).map(({ prompt }) => prompt)
            assert.deepStrictEqual(
              ran,
              ran.length === 1 ? [text("one")] : [text("one"), text("two")]
            )
            const lines = yield* transcript(id)
            assert.isFalse(
              lines.some((line) => line.startsWith("error") || line === "idle: error"),
              lines.join("\n")
            )
            assert.isFalse(driver.overlapped)
            ways.add(
              `${then}: ${ran.length === 1 ? "dropped" : agent.turns.length === 2 ? "old" : "new"}`
            )
            if (then !== "close") {
              yield* manager.cancel(id)
              yield* manager.prompt(id, text("last"))
              while (turnsIn(driver, checkout.path).length === ran.length) yield* Effect.yieldNow
              assert.deepStrictEqual(turnsIn(driver, checkout.path).at(-1)?.prompt, text("last"))
              yield* manager.close(id)
            }
            // `startTurn` takes the next process opened, so use up this one's.
            for (const { options } of driver.sessions) {
              if (options.cwd === checkout.path && options !== agent.options) {
                yield* driver.nextSession
              }
            }
          }
        }
        // The sweep covers a prompt that the old process ran and one it did not.
        assert.includeMembers([...ways], ["nothing: old", "nothing: new"])
      }),
    120_000
  )
})

layer(NodeServices.layer)("SessionActors: the Agent Manager restarts", (it) => {
  it.effect("ends every process, and settles the turn it cut off when it starts again", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const before = yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const cutOff = yield* newSession()
        const agent = yield* startTurn(cutOff.id, "one")
        agent.emit({ type: "native_session_id", nativeSessionId: "native_1" })
        agent.emit(asks("a"))
        agent.emit(question("batch"))
        yield* logged(cutOff.id, "question_request")
        const [batch] = (yield* manager.listPendingQuestions(cutOff.id)).requests
        assert.isDefined(batch)
        const [request] = yield* pendingIds(cutOff.id)
        assert.isDefined(request)

        const held = yield* newSession()
        yield* startTurn(held.id, "lost")
        yield* manager.prompt(held.id, text("held"))

        const done = yield* newSession()
        const idle = yield* startTurn(done.id)
        idle.emit(ended)
        yield* logged(done.id, "idle: end_turn")
        yield* newSession()
        return { cutOff, held, done, request, batch, agents: driver.sessions }
      }).pipe(Effect.provide(managerAt(dataDir)))
      assert.strictEqual(before.agents.length, 3)
      assert.isTrue(before.agents.every(({ closed }) => closed))

      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const sessions = yield* SessionStore
        const driver = yield* FakeDriver
        const { cutOff, held, done, request } = before

        // The stopping process wrote nothing. The new one settled both turns.
        assert.deepStrictEqual(yield* transcript(cutOff.id), [
          "user: one",
          "running",
          "asked: Run a?",
          "requires_action",
          "question_request",
          "answered: cancelled",
          "question_resolved",
          "idle: error"
        ])
        assert.deepStrictEqual((yield* manager.listPendingQuestions(cutOff.id)).requests, [])
        const lateQuestion = manager.answerQuestion(before.batch.id, { outcome: "cancelled" })
        assert.strictEqual((yield* Effect.flip(lateQuestion))._tag, "QuestionAlreadyAnswered")
        assert.deepStrictEqual((yield* transcript(done.id)).slice(-1), ["idle: end_turn"])
        const late = manager.answerPermission(request, selected("yes"))
        assert.strictEqual((yield* Effect.flip(late))._tag, "PermissionAlreadyAnswered")

        // Only the session with a prompt to run has an agent.
        const agent = yield* driver.nextSession
        const turn = yield* agent.nextTurn
        assert.deepStrictEqual(turn.prompt, text("held"))
        assert.match(turn.context ?? "", restarted)
        yield* quiet
        assert.deepStrictEqual(
          driver.opens.map(({ cwd }) => cwd),
          [held.checkout.path]
        )

        // The other is told with its next prompt, and only then.
        assert.isNotNull((yield* sessions.resumeState(cutOff.id)).interruptedAt)
        driver.failStartTurn = new AgentError({ agent: "claude", message: "Broken pipe" })
        yield* manager.prompt(cutOff.id, text("two"))
        assert.strictEqual((yield* driver.nextSession).options.nativeSessionId, "native_1")
        yield* logged(cutOff.id, "idle: error", 2)
        const resumed = yield* startTurn(cutOff.id, "three")
        assert.match(resumed.turns[0]?.context ?? "", restarted)
        resumed.emit(ended)
        yield* logged(cutOff.id, "idle: end_turn")
        yield* manager.prompt(cutOff.id, text("four"))
        assert.isUndefined((yield* resumed.nextTurn).context)
        assert.isNull((yield* sessions.resumeState(cutOff.id)).interruptedAt)
      }).pipe(Effect.provide(managerAt(dataDir)))
    })
  )

  it.effect("ends what a killed one left running before it recovers or starts anything", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const [cutOff, idle] = yield* Effect.gen(function* () {
        const { id } = yield* newSession()
        yield* startTurn(id)
        // Idle when it stops, so nothing of it was cut off. It has a process too.
        const other = yield* newSession()
        const agent = yield* startTurn(other.id)
        agent.emit(ended)
        yield* logged(other.id, "idle: end_turn")
        return [id, other.id] as const
      }).pipe(Effect.provide(managerAt(dataDir)))

      const release = yield* Deferred.make<void>()
      const asked = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      const starting = yield* Layer.buildWithScope(
        managerAt(
          dataDir,
          Effect.gen(function* () {
            const driver = yield* FakeDriver
            driver.holdEndLeftovers = Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Deferred.await(release))
            )
          })
        ),
        scope
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(asked)
      yield* quiet
      assert.isUndefined(starting.pollUnsafe())
      yield* Deferred.succeed(release, undefined)
      const context = yield* Fiber.join(starting)

      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        assert.deepStrictEqual(driver.leftovers, [
          { sessionId: cutOff, opens: 0 },
          { sessionId: idle, opens: 0 }
        ])
        assert.strictEqual((yield* manager.get(cutOff)).state, "idle")
        yield* startTurn(cutOff)
        assert.deepStrictEqual(driver.leftovers.slice(2), [{ sessionId: cutOff, opens: 0 }])
      }).pipe(Effect.provide(context))
      yield* Scope.close(scope, Exit.void)
    })
  )

  it.effect("starts no second agent while the first may still be running", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const id = yield* Effect.gen(function* () {
        const session = yield* newSession()
        yield* startTurn(session.id)
        return session.id
      }).pipe(Effect.provide(managerAt(dataDir)))
      const failure = new AgentError({ agent: "claude", message: "It will not end." })

      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        // The session is settled all the same.
        assert.strictEqual((yield* manager.get(id)).state, "idle")
        driver.failEndLeftovers = failure
        yield* manager.prompt(id, text("go on"))
        yield* logged(id, "error: Claude could not start")
        assert.lengthOf(driver.opens, 0)
        yield* manager.prompt(id, text("again"))
        yield* driver.nextSession
        assert.lengthOf(driver.leftovers, 3)
      }).pipe(
        Effect.provide(
          managerAt(
            dataDir,
            Effect.gen(function* () {
              const driver = yield* FakeDriver
              driver.failEndLeftovers = failure
            })
          )
        )
      )
    })
  )

  it.effect("remembers what a killed one left running until it has been ended", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const failure = new AgentError({ agent: "claude", message: "It will not end." })
      const id = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const session = yield* newSession()
        yield* startTurn(session.id)
        // It can be ended all the same.
        yield* sql`UPDATE sessions SET config = 'unreadable' WHERE id = ${session.id}`
        return session.id
      }).pipe(Effect.provide(managerAt(dataDir)))

      /** The clean-ups of one run, whose first one fails if it is to. */
      const run = <A, E>(fails: boolean, self: Effect.Effect<A, E, SessionManager | FakeDriver>) =>
        Effect.gen(function* () {
          yield* self
          return (yield* FakeDriver).leftovers.map(({ sessionId }) => sessionId)
        }).pipe(
          Effect.provide(
            managerAt(
              dataDir,
              Effect.gen(function* () {
                if (fails) (yield* FakeDriver).failEndLeftovers = failure
              })
            )
          )
        )
      assert.deepStrictEqual(yield* run(true, Effect.void), [id])
      // Idle by now, and tried again all the same, also when it is closed.
      const close = Effect.gen(function* () {
        const driver = yield* FakeDriver
        driver.failEndLeftovers = failure
        // It is closed, and cannot be shown.
        yield* Effect.flip((yield* SessionManager).close(id))
      })
      assert.deepStrictEqual(yield* run(true, close), [id, id])
      assert.deepStrictEqual(yield* run(true, Effect.void), [id])
      // Closing it once more tries once more.
      const again = Effect.gen(function* () {
        yield* Effect.flip((yield* SessionManager).close(id))
      })
      assert.deepStrictEqual(yield* run(true, again), [id, id])
      assert.deepStrictEqual(yield* run(false, Effect.void), [])
    })
  )

  it.effect("recovers the sessions it can, and the others when they are used", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const [broken, unreadable, well] = yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const sql = yield* SqlClient.SqlClient
        const ids = []
        for (let i = 0; i < 3; i++) {
          const { id } = yield* newSession()
          yield* startTurn(id, "lost")
          yield* manager.prompt(id, text("held"))
          ids.push(id)
        }
        yield* sql`
          CREATE TRIGGER broken BEFORE UPDATE OF interrupted_at ON sessions
          WHEN OLD.id = ${sql.literal(`'${ids[0]}'`)}
          BEGIN SELECT RAISE(ABORT, 'refused by the test'); END
        `
        yield* sql`UPDATE sessions SET config = '' WHERE id = ${ids[1] ?? ""}`
        return ids as [SessionId, SessionId, SessionId]
      }).pipe(Effect.provide(managerAt(dataDir)))

      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const sql = yield* SqlClient.SqlClient
        const agent = yield* driver.nextSession
        assert.deepStrictEqual((yield* agent.nextTurn).prompt, text("held"))
        assert.deepStrictEqual((yield* transcript(well)).slice(-2), ["idle: error", "running"])
        yield* logged(unreadable, "error: The agent could not start")
        assert.include(yield* transcript(unreadable), "idle: error")
        assert.strictEqual((yield* manager.get(broken)).state, "running")

        yield* sql`DROP TRIGGER broken`
        yield* manager.prompt(broken, text("two"))
        const second = yield* driver.nextSession
        const turn = yield* second.nextTurn
        assert.deepStrictEqual(turn.prompt, text("held"))
        assert.match(turn.context ?? "", restarted)
        assert.strictEqual(driver.opens.length, 2)
      }).pipe(Effect.provide(managerAt(dataDir)))
    })
  )

  it.effect("runs nothing in a session that was being closed or cancelled when it stopped", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      for (const how of ["close", "cancel"] as const) {
        const scope = yield* Scope.make()
        const context = yield* Layer.buildWithScope(managerAt(dataDir), scope)
        const id = yield* Effect.gen(function* () {
          const manager = yield* SessionManager
          const driver = yield* FakeDriver
          const session = yield* newSession()
          yield* startTurn(session.id, "one")
          yield* manager.prompt(session.id, text("held"))
          driver.ignoreInterrupt = true
          yield* Effect.forkIn(Effect.exit(manager[how](session.id)), scope)
          yield* logged(session.id, stoppedNotice)
          return session.id
        }).pipe(Effect.provide(context))
        yield* Scope.close(scope, Exit.void)

        yield* Effect.gen(function* () {
          const manager = yield* SessionManager
          const log = yield* UpdateLog
          const driver = yield* FakeDriver
          yield* quiet
          assert.strictEqual(driver.opens.length, 0)
          assert.isFalse(yield* log.hasUndispatched(id))
          assert.isUndefined((yield* manager.get(id)).closedAt)
          assert.isDefined((yield* manager.close(id)).closedAt)
        }).pipe(Effect.provide(managerAt(dataDir)))
      }
    })
  )

  it.effect("starts, and says why, when a held prompt's agent cannot", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const id = yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const session = yield* newSession()
        driver.failOpen = new AgentNotLoggedIn({ agent: "claude" })
        yield* manager.prompt(session.id, text("held"))
        yield* logged(session.id, couldNotStart)
        return session.id
      }).pipe(Effect.provide(managerAt(dataDir)))

      const stillNot = Effect.gen(function* () {
        const driver = yield* FakeDriver
        driver.failOpen = new AgentNotLoggedIn({ agent: "claude" })
      })
      yield* logged(id, couldNotStart, 2).pipe(Effect.provide(managerAt(dataDir, stillNot)))

      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const turn = yield* (yield* driver.nextSession).nextTurn
        assert.deepStrictEqual(turn.prompt, text("held"))
        // No turn of it was ever cut off.
        assert.isUndefined(turn.context)
      }).pipe(Effect.provide(managerAt(dataDir)))
    })
  )

  it.effect("tells the agent once that it lost its memory, however long that takes", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const lost = /could not be resumed/
      const id = yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const manager = yield* SessionManager
        const session = yield* newSession()
        const first = yield* startTurn(session.id, "one")
        first.emit({ type: "native_session_id", nativeSessionId: "native_1" })
        yield* first.exit
        yield* logged(session.id, "idle: error")

        // A new process, with an id of its own, that does not take the turn.
        driver.failOpen = new AgentSessionLost()
        driver.failStartTurn = new AgentError({ agent: "claude", message: "Broken pipe" })
        yield* manager.prompt(session.id, text("two"))
        const second = yield* driver.nextSession
        yield* logged(session.id, "idle: error", 2)
        assert.strictEqual(second.turns.length, 0)
        return session.id
      }).pipe(Effect.provide(managerAt(dataDir)))

      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore
        const agent = yield* startTurn(id, "three")
        assert.isUndefined(agent.options.nativeSessionId)
        assert.match(agent.turns[0]?.context ?? "", lost)
        yield* quiet
        assert.isNull((yield* sessions.resumeState(id)).memoryLostAt)
        yield* agent.exit
        yield* logged(id, "idle: error", 3)
        assert.isUndefined((yield* startTurn(id, "four")).turns[0]?.context)
        const notices = (yield* transcript(id)).filter((line) => line.startsWith("warning"))
        assert.deepStrictEqual(notices, ["warning: The agent no longer remembers this session"])
      }).pipe(Effect.provide(managerAt(dataDir)))
    })
  )

  it.effect("gives the restart notice once, also when the turn ends before it is confirmed", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const id = yield* Effect.gen(function* () {
        const session = yield* newSession()
        yield* startTurn(session.id, "lost")
        return session.id
      }).pipe(Effect.provide(managerAt(dataDir)))

      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const sessions = yield* SessionStore
        const confirmed = yield* Deferred.make<void>()
        driver.holdStartTurn = Deferred.await(confirmed)
        const agent = yield* startTurn(id, "one")
        assert.match(agent.turns[0]?.context ?? "", restarted)
        agent.emit(ended)
        yield* logged(id, "idle: end_turn")
        yield* (yield* SessionManager).prompt(id, text("two"))
        yield* quiet
        // The next turn waits until the driver is done with this one.
        assert.strictEqual(agent.turns.length, 1)
        delete driver.holdStartTurn
        yield* Deferred.succeed(confirmed, undefined)
        assert.isUndefined((yield* agent.nextTurn).context)
        assert.isNull((yield* sessions.resumeState(id)).interruptedAt)
        yield* agent.exit
        yield* logged(id, "idle: error", 2)
        assert.isUndefined((yield* startTurn(id, "three")).turns[0]?.context)
      }).pipe(Effect.provide(managerAt(dataDir)))
    })
  )

  it.effect("stops, also when a process cannot be ended", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const scope = yield* Scope.make()
      const context = yield* Layer.buildWithScope(managerAt(dataDir), scope)
      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const { id } = yield* newSession()
        yield* startTurn(id)
        driver.holdClose = Effect.never
      }).pipe(Effect.provide(context))
      const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
        startImmediately: true
      })
      yield* TestClock.adjust("20 seconds")
      yield* Fiber.join(stopping)
    })
  )

  it.effect("records the removal of a worktree that it stops in the middle of", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const scope = yield* Scope.make()
      const context = yield* Layer.buildWithScope(managerAt(dataDir), scope)
      const reached = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const id = yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const checkouts = yield* FakeCheckouts
        const session = yield* newSession()
        yield* manager.close(session.id)
        checkouts.holdRemove = Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(go))
        )
        yield* Effect.forkIn(Effect.exit(manager.removeWorktree(session.id)), scope)
        yield* Deferred.await(reached)
        return session.id
      }).pipe(Effect.provide(context))
      const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void), {
        startImmediately: true
      })
      yield* quiet
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(stopping)

      yield* Effect.gen(function* () {
        const { checkout } = yield* (yield* SessionManager).get(id)
        assert.isTrue(checkout.type === "worktree" && checkout.removed)
      }).pipe(Effect.provide(managerAt(dataDir)))
    })
  )
})

const noticeOf = (decision: Entry) => `<kunkodo-touched-decision id="${decision.id}"`

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000005ab")
const changed = ["src/db.ts"]

/**
 * A Coordinator with every session in the workstream, whose log is `log`.
 * While `held` is set, it does not answer where the session is.
 */
const elsewhere = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000005af")

/**
 * A Coordinator whose log is `log`, with the session in `current`. While
 * `held.hold` is set it does not answer for any workstream; it never does
 * for one in `slow`.
 */
const coordinatorOf = (
  log: Array<Entry>,
  held: { hold: boolean } = { hold: false },
  options: { readonly current?: WorkstreamId; readonly slow?: ReadonlySet<WorkstreamId> } = {}
) =>
  fakeCoordinator(undefined, {
    FindSessionWorkstream: () =>
      Effect.succeed({ workstream: workstreamOf(options.current ?? workstreamId) }),
    ListEntries: ({ workstreamId: asked }) =>
      Effect.suspend(() =>
        held.hold || options.slow?.has(asked) === true
          ? Effect.never
          : Effect.succeed({ entries: log.filter((entry) => entry.workstreamId === asked) })
      )
  })

/** A Coordinator that is not set up on this machine. */
const noCoordinator = Layer.succeed(
  CoordinatorConnection,
  CoordinatorConnection.of({
    start: () => Effect.die("not used"),
    events: () => Stream.never,
    manager: () => Effect.fail(new CoordinatorConnectionError({ step: "token" }))
  })
)

layer(NodeServices.layer)("SessionActors: stale notices", (it) => {
  /**
   * A session, and another of its project whose turn 1 evidenced an approved
   * decision on the file the session's turns change.
   */
  const touchable = Effect.fn("touchable")(function* (kind: AgentKind, log: Array<Entry>) {
    const manager = yield* SessionManager
    const session = yield* newSession({ agent: kind })
    const writer = yield* manager.create({ projectId: session.projectId, agent: kind })
    yield* decisionBoundary(writer.id, workstreamId, changed)
    const made = approvedDecision(workstreamId, session.projectId, "Use SQLite", changed, {
      id: writer.id,
      turn: 1
    })
    log.push(made.decision, made.evidence, made.approval)
    return { session, decision: made.decision }
  })

  for (const kind of ["claude", "codex"] as const) {
    it.effect(`gives ${kind} a notice once, with the next prompt, never waking it`, () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        const log: Array<Entry> = []
        yield* Effect.gen(function* () {
          const manager = yield* SessionManager
          const driver = yield* FakeDriver
          const tokens = yield* McpTokens
          const { session, decision } = yield* touchable(kind, log)
          const agent = yield* startTurn(session.id, "one")
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn")
          yield* quiet
          // Kept for the next prompt: the session is not woken for it.
          assert.strictEqual(agent.turns.length, 1)
          assert.strictEqual((yield* transcript(session.id)).at(-1), "idle: end_turn")

          yield* manager.prompt(session.id, text("two"))
          const second = yield* agent.nextTurn
          assert.include(second.context ?? "", noticeOf(decision))
          assert.include(second.context ?? "", 'turns="1" files="src/db.ts"')
          assert.include(second.context ?? "", "supersede it")
          // The user's words as they were: the notice is the manager's own.
          assert.deepStrictEqual(second.prompt, text("two"))
          assert.notInclude((yield* transcript(session.id)).join("\n"), "kunkodo-touched")
          assert.isFalse((yield* tokens.decisionTurn(session.id)).unvouchedEvent)

          // Turn 2 touched it again; then a turn that changes nothing.
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn", 2)
          yield* manager.prompt(session.id, text("three"))
          assert.include((yield* agent.nextTurn).context ?? "", 'turns="2"')
          assert.strictEqual(driver.sessions.length, 1)
        }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), kind, changed)))
      })
    )

    it.effect(`gives ${kind} the notice with a prompt queued before the turn ended`, () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        const log: Array<Entry> = []
        yield* Effect.gen(function* () {
          const manager = yield* SessionManager
          const { session, decision } = yield* touchable(kind, log)
          const agent = yield* startTurn(session.id, "one")
          yield* manager.prompt(session.id, text("queued"))
          agent.emit(ended)
          const queued = yield* agent.nextTurn
          assert.deepStrictEqual(queued.prompt, text("queued"))
          assert.include(queued.context ?? "", noticeOf(decision))
        }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), kind, changed)))
      })
    )

    it.effect(`keeps ${kind}'s notice over a restart until a prompt carries it`, () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        const log: Array<Entry> = []
        const { id, decision } = yield* Effect.gen(function* () {
          const made = yield* touchable(kind, log)
          const agent = yield* startTurn(made.session.id, "one")
          agent.emit(ended)
          yield* logged(made.session.id, "idle: end_turn")
          return { id: made.session.id, decision: made.decision }
        }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), kind, changed)))

        // Restarted on a turn that changes nothing.
        yield* Effect.gen(function* () {
          const store = yield* CheckerStore
          const agent = yield* startTurn(id, "two")
          assert.include(agent.turns[0]?.context ?? "", noticeOf(decision))
          yield* quiet
          assert.deepStrictEqual(yield* store.notices(id), [])
          agent.emit(ended)
          yield* logged(id, "idle: end_turn", 2)
          yield* (yield* SessionManager).prompt(id, text("three"))
          assert.isUndefined((yield* agent.nextTurn).context)
        }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), kind)))
      })
    )
  }

  it.effect(
    "keeps the notice for the prompt after when the Coordinator does not answer in time",
    () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        const log: Array<Entry> = []
        const held = { hold: false }
        yield* Effect.gen(function* () {
          const manager = yield* SessionManager
          const { session, decision } = yield* touchable("claude", log)
          const agent = yield* startTurn(session.id, "one")
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn")
          held.hold = true
          yield* manager.prompt(session.id, text("two"))
          yield* quiet
          yield* TestClock.adjust(noticeWait)
          assert.isUndefined((yield* agent.nextTurn).context)
          held.hold = false
          agent.emit(ended)
          yield* logged(session.id, "idle: end_turn", 2)
          yield* manager.prompt(session.id, text("three"))
          assert.include((yield* agent.nextTurn).context ?? "", noticeOf(decision))
        }).pipe(
          Effect.provide(
            managerAt(dataDir, Effect.void, coordinatorOf(log, held), "claude", changed)
          )
        )
      })
  )

  it.effect("tells what one workstream answers while another does not", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const log: Array<Entry> = []
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const store = yield* CheckerStore
        const { session, decision } = yield* touchable("claude", log)
        const other = yield* manager.create({ projectId: session.projectId, agent: "claude" })
        yield* decisionBoundary(other.id, elsewhere, changed)
        const slowOne = approvedDecision(elsewhere, session.projectId, "Elsewhere", changed, {
          id: other.id,
          turn: 1
        })
        log.push(slowOne.decision, slowOne.evidence, slowOne.approval)
        const agent = yield* startTurn(session.id, "one")
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        yield* manager.prompt(session.id, text("two"))
        yield* quiet
        yield* TestClock.adjust(noticeWait)
        const context = (yield* agent.nextTurn).context ?? ""
        assert.include(context, noticeOf(decision))
        assert.notInclude(context, slowOne.decision.id)
        // Only the touch that got no answer waits for the next prompt.
        assert.deepStrictEqual(
          (yield* store.notices(session.id)).map(({ workstreamId: kept }) => kept),
          [elsewhere]
        )
      }).pipe(
        Effect.provide(
          managerAt(
            dataDir,
            Effect.void,
            coordinatorOf(log, undefined, { slow: new Set([elsewhere]) }),
            "claude",
            changed
          )
        )
      )
    })
  )

  it.effect("marks a decision of another workstream than the session's, to report", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const log: Array<Entry> = []
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const { session, decision } = yield* touchable("claude", log)
        const agent = yield* startTurn(session.id, "one")
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        yield* manager.prompt(session.id, text("two"))
        const context = (yield* agent.nextTurn).context ?? ""
        assert.include(context, `${noticeOf(decision)} workstream="${workstreamId}" outside="true"`)
        assert.include(context, "you cannot supersede it from this session")
        assert.include(context, "say so in your reply or in a report")
      }).pipe(
        Effect.provide(
          managerAt(
            dataDir,
            Effect.void,
            coordinatorOf(log, undefined, { current: elsewhere }),
            "claude",
            changed
          )
        )
      )
    })
  )

  it.effect("tells nothing of a decision no longer approved, and drops its touch", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const log: Array<Entry> = []
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const store = yield* CheckerStore
        const { session, decision } = yield* touchable("claude", log)
        log.push(reviewOf(workstreamId, decision, "dispute"))
        const agent = yield* startTurn(session.id, "one")
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        yield* manager.prompt(session.id, text("two"))
        assert.isUndefined((yield* agent.nextTurn).context)
        assert.deepStrictEqual(yield* store.notices(session.id), [])
      }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), "claude")))
    })
  )

  it.effect("keeps the touch and sends nothing when the turn is cancelled during the wait", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const log: Array<Entry> = []
      const held = { hold: false }
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const store = yield* CheckerStore
        const { session, decision } = yield* touchable("claude", log)
        const agent = yield* startTurn(session.id, "one")
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        held.hold = true
        yield* manager.prompt(session.id, text("two"))
        yield* quiet
        yield* manager.cancel(session.id)
        yield* logged(session.id, "idle: cancelled")
        yield* TestClock.adjust(noticeWait)
        yield* quiet
        // The agent never got it, and the touch waits for the next prompt,
        // beside the one of the cancelled turn's own boundary.
        assert.strictEqual(agent.turns.length, 1)
        assert.deepStrictEqual(
          (yield* store.notices(session.id)).map(({ turn }) => turn),
          [1, 2]
        )
        held.hold = false
        yield* manager.prompt(session.id, text("three"))
        const next = yield* agent.nextTurn
        assert.deepStrictEqual(next.prompt, text("three"))
        assert.include(next.context ?? "", noticeOf(decision))
      }).pipe(
        Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log, held), "claude", changed))
      )
    })
  )

  it.effect("keeps the notice when the Coordinator is not set up", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const log: Array<Entry> = []
      const id = yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const store = yield* CheckerStore
        const { session } = yield* touchable("claude", log)
        const agent = yield* startTurn(session.id, "one")
        agent.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        yield* manager.prompt(session.id, text("two"))
        assert.isUndefined((yield* agent.nextTurn).context)
        assert.strictEqual((yield* store.notices(session.id)).length, 1)
        return session.id
      }).pipe(Effect.provide(managerAt(dataDir, Effect.void, noCoordinator, "claude", changed)))
      yield* Effect.gen(function* () {
        assert.include((yield* startTurn(id, "three")).turns[0]?.context ?? "", "kunkodo-touched")
      }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), "claude")))
    })
  )

  it.effect("gives the notice again when the agent did not take the prompt", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const log: Array<Entry> = []
      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const manager = yield* SessionManager
        const { session, decision } = yield* touchable("claude", log)
        const first = yield* startTurn(session.id, "one")
        first.emit(ended)
        yield* logged(session.id, "idle: end_turn")
        driver.failStartTurn = new AgentError({ agent: "claude", message: "Broken pipe" })
        yield* manager.prompt(session.id, text("two"))
        yield* logged(session.id, "idle: error")
        // Its process is ended; the next one gets the notice.
        const next = yield* startTurn(session.id, "three")
        assert.include(next.turns[0]?.context ?? "", noticeOf(decision))
      }).pipe(
        Effect.provide(managerAt(dataDir, Effect.void, coordinatorOf(log), "claude", changed))
      )
    })
  )
})
