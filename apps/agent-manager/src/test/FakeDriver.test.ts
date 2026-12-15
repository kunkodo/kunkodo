import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { AgentError, AgentNotLoggedIn, SessionId, UserMessageId } from "@kunkodo/protocol"
import { Effect, Stream } from "effect"
import type { DriverTurn } from "../AgentDriver.ts"
import { FakeDriver } from "./FakeDriver.ts"

const turn: DriverTurn = {
  messageId: UserMessageId.make("019bad50-1234-7000-8000-000000000000"),
  prompt: [{ type: "text", text: "hello" }]
}
const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const options = { sessionId, cwd: "/tmp", config: { mode: "default" } }

it.effect("scripts ordered output and cancels once, closing with the scope", () =>
  Effect.gen(function* () {
    const driver = yield* FakeDriver
    const closedSession = yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* driver.open(options)
        const fake = yield* driver.nextSession
        yield* session.startTurn(turn)
        assert.deepEqual(yield* fake.nextTurn, turn)
        fake.emit({ type: "native_session_id", nativeSessionId: "abc" })
        yield* session.interrupt
        yield* session.interrupt
        yield* session.setConfig({ mode: "plan" })
        assert.equal(fake.config.mode, "plan")
        assert.equal(fake.interrupts, 1)
        assert.deepEqual(yield* Stream.runCollect(Stream.take(session.events, 2)), [
          { type: "native_session_id", nativeSessionId: "abc" },
          { type: "turn_ended", stopReason: "cancelled" }
        ])
        return fake
      })
    )
    assert.equal(closedSession.closed, true)
  }).pipe(Effect.provide(FakeDriver.layer))
)

it.effect("fails open and prompt once, and surfaces process exit", () =>
  Effect.gen(function* () {
    const driver = yield* FakeDriver
    driver.failOpen = new AgentNotLoggedIn({ agent: "claude" })
    assert.equal((yield* Effect.flip(driver.open(options)))._tag, "AgentNotLoggedIn")
    const session = yield* driver.open(options)
    const fake = yield* driver.nextSession
    driver.failStartTurn = new AgentError({ agent: "claude", message: "no" })
    assert.equal((yield* Effect.flip(session.startTurn(turn))).message, "no")
    yield* session.startTurn(turn)
    assert.deepEqual(fake.turns, [turn])
    yield* fake.exit
    assert.equal(
      (yield* Effect.flip(Stream.runDrain(session.events))).message,
      "Fake process exited"
    )
  }).pipe(Effect.provide(FakeDriver.layer))
)
