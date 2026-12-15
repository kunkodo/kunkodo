import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import {
  AgentCliMissing,
  AgentCliTooOld,
  AgentError,
  AgentNotLoggedIn,
  InvalidConfigOption,
  type PermissionOutcome,
  type SessionId,
  ToolCallId
} from "@kunkodo/protocol"
import {
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  References,
  Scope
} from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { AgentSessionLost } from "./AgentDriver.ts"
import { FakeDriver } from "./FakeDriver.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionManager } from "./SessionManager.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { SessionStore } from "./SessionStore.ts"
import {
  asks,
  ended,
  logged,
  managerAt,
  newSession,
  quiet,
  says,
  startTurn,
  TestManager,
  text,
  transcript
} from "./TestManager.ts"
import { allow, interleaved, refuse, tempDataDir } from "./TestStores.ts"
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
      assert.deepStrictEqual(agent.options, { cwd: checkout.path, config })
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
      yield* sql`UPDATE sessions SET agent = 'gemini' WHERE id = ${id}`

      assert.strictEqual((yield* Effect.flip(manager.close(id)))._tag, "StoreError")

      assert.isTrue(agent.closed)
      assert.strictEqual(agent.turns.length, 1)
      assert.strictEqual((yield* transcript(id)).at(-1), "closed")
      yield* projects.remove(projectId)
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
      assert.match(second.turns[0]?.context ?? "", /could not be resumed/)
      assert.deepStrictEqual((yield* transcript(id)).slice(-2), [
        "warning: Claude no longer remembers this session",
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

  it.effect("has the agent take, before its next turn, a change it did not answer", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const { id } = yield* newSession()
      const agent = yield* startTurn(id, "one")
      driver.holdSetConfig = Effect.never
      const change = yield* Effect.forkChild(manager.setConfig(id, "mode", "plan"), {
        startImmediately: true
      })
      yield* TestClock.adjust("10 seconds")
      assert.strictEqual((yield* Fiber.join(change)).config.mode, "plan")
      assert.strictEqual(agent.config.mode, "default")

      delete driver.holdSetConfig
      yield* manager.prompt(id, text("two"))
      agent.emit(ended)
      yield* agent.nextTurn
      assert.strictEqual(agent.config.mode, "plan")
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
        yield* logged(cutOff.id, "requires_action")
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
        return { cutOff, held, done, request, agents: driver.sessions }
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
          "answered: cancelled",
          "idle: error"
        ])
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
        yield* sql`UPDATE sessions SET agent = 'gemini' WHERE id = ${ids[1] ?? ""}`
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
})
