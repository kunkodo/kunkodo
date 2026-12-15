import assert from "node:assert/strict"
import type { CanUseTool, SDKUserMessage, Query } from "@anthropic-ai/claude-agent-sdk"
import { it } from "@effect/vitest"
import { AgentError, UserMessageId, type AgentStatus } from "@kunkodo/protocol"
import { Effect, Fiber, type Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { setImmediate } from "node:timers/promises"
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import type { AgentDriver, DriverSession, DriverTurn } from "../AgentDriver.ts"
import { ClaudeDriver, type ClaudeSdk } from "./ClaudeDriver.ts"

const messageId = UserMessageId.make("019bad50-1234-7000-8000-000000000000")
const turn: DriverTurn = {
  messageId,
  prompt: [
    { type: "text", text: "hello" },
    { type: "resource_link", name: "a", uri: "file:///a" }
  ],
  context: "restarted"
}
const openOptions = { cwd: "/repo", config: { mode: "default" } }
const status = {
  found: true,
  version: "2.1.346",
  path: "/test/claude",
  requiredVersion: "2.1.326",
  loggedIn: true
} as const
const ok = {
  type: "result",
  subtype: "success",
  is_error: false,
  stop_reason: "end_turn",
  user_message_uuid: messageId
}
const sdkFailure = () => new AgentError({ agent: "claude", message: "fake SDK failure" })
const untilEnd = (session: DriverSession) =>
  Stream.runCollect(Stream.takeUntil(session.events, (e) => e.type === "turn_ended"))

class TestSdk implements ClaudeSdk {
  status = Effect.succeed<AgentStatus>(status)
  readable = true
  transcriptsReadable = () => Effect.succeed(this.readable)
  options!: Parameters<ClaudeSdk["query"]>[0]["options"]
  output!: ReadableStreamDefaultController<unknown>
  inputs: SDKUserMessage[] = []
  received = Effect.fnUntraced(
    function* (this: TestSdk, count: number) {
      while (this.inputs.length < count) yield* Effect.promise(() => setImmediate())
      return this.inputs
    }.bind(this)
  )
  calls: string[] = []
  initialize = async (): Promise<unknown> => ({})
  interrupt: Query["interrupt"] = async () => {
    this.calls.push("interrupt")
    return undefined
  }
  setMode: Query["setPermissionMode"] = async (mode) => ({ mode })
  query: ClaudeSdk["query"] = ({ prompt, options }) => {
    this.calls.push("query")
    this.options = options
    const stream = new ReadableStream<unknown>({
      start: (controller) => {
        this.output = controller
      }
    })
    const read = async () => {
      for await (const input of prompt) this.inputs.push(input)
    }
    void read()
    return {
      [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      initializationResult: this.initialize,
      interrupt: () => this.interrupt(),
      setPermissionMode: (mode) => {
        this.calls.push(mode)
        return this.setMode(mode)
      },
      setModel: async (model) => {
        this.calls.push(model ?? "default")
      },
      close: () => {
        this.calls.push("close")
      }
    }
  }
  ask(opts: Partial<Parameters<CanUseTool>[2]> = {}, name = "Bash") {
    return this.options.canUseTool(
      name,
      { command: "ls" },
      { toolUseID: "tool", requestId: "request", signal: new AbortController().signal, ...opts }
    )
  }
}

function test(
  name: string,
  run: (sdk: TestSdk, driver: AgentDriver) => Effect.Effect<void, unknown, Scope.Scope>
) {
  it.effect(name, () => {
    const sdk = new TestSdk()
    return Effect.gen(function* () {
      const driver = yield* ClaudeDriver
      yield* run(sdk, driver)
    }).pipe(Effect.provide(ClaudeDriver.layerWith(sdk)))
  })
}

test("uses the installed executable, sends context by hook and reuses one query", (sdk, driver) =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* driver.open(openOptions)
        assert.partialDeepStrictEqual(sdk.options, {
          pathToClaudeCodeExecutable: status.path,
          settingSources: ["user", "project", "local"],
          permissionMode: "default",
          includePartialMessages: true
        })
        yield* session.startTurn(turn)
        assert.partialDeepStrictEqual((yield* sdk.received(1))[0], {
          uuid: messageId,
          origin: { kind: "human" },
          message: {
            content: [
              { type: "text", text: "hello" },
              { type: "text", text: "a (file:///a)" }
            ]
          }
        })
        const hook = sdk.options.hooks?.UserPromptSubmit?.[0]?.hooks[0]
        if (!hook) return yield* sdkFailure()
        const context = yield* Effect.tryPromise({
          try: (signal) =>
            hook(
              {
                hook_event_name: "UserPromptSubmit",
                session_id: "hidden",
                transcript_path: "",
                cwd: "/repo",
                prompt: "hello"
              },
              undefined,
              { signal }
            ),
          catch: sdkFailure
        })
        assert.partialDeepStrictEqual(context, {
          hookSpecificOutput: {
            additionalContext:
              "This notice is from the Kunkodo Agent Manager, not from the user: restarted"
          }
        })
        sdk.output.enqueue({ ...ok, session_id: "first-id" })
        assert.deepEqual((yield* untilEnd(session))[0], {
          type: "native_session_id",
          nativeSessionId: "first-id"
        })
        const next = { model: "sonnet", mode: "plan" }
        assert.deepEqual(yield* session.setConfig(next), next)
        yield* session.startTurn(turn)
        sdk.output.enqueue({ ...ok, session_id: "second-id" })
        assert.deepEqual((yield* untilEnd(session)).slice(0, 3), [
          { type: "config_changed", config: { model: "sonnet", mode: "default" } },
          { type: "config_changed", config: next },
          { type: "native_session_id", nativeSessionId: "second-id" }
        ])
        assert.equal((yield* sdk.received(2)).length, 2)
      })
    )
    assert.deepEqual(sdk.calls, ["query", "sonnet", "plan", "close"])
  }))

test("rejects unknown modes and broken model names before control requests", (_, driver) =>
  Effect.gen(function* () {
    assert.equal(
      (yield* Effect.flip(driver.validateConfig({ mode: "bypassPermissions" }))).configId,
      "mode"
    )
    assert.equal(
      (yield* Effect.flip(driver.validateConfig({ mode: "default", model: " " }))).configId,
      "model"
    )
  }))

test("checks presence, version and login before spawning", (sdk, driver) =>
  Effect.gen(function* () {
    for (const [info, tag] of [
      [{ found: false, requiredVersion: "2.1.326", loggedIn: false }, "AgentCliMissing"],
      [{ ...status, version: "2.1.99" }, "AgentCliTooOld"],
      [{ ...status, loggedIn: false }, "AgentNotLoggedIn"]
    ] as const) {
      sdk.status = Effect.succeed<AgentStatus>(info)
      assert.equal((yield* Effect.flip(driver.open(openOptions)))._tag, tag)
    }
    assert.deepEqual(sdk.calls, [])
  }))

// What the CLI does when it cannot resume: the handshake fails, then a last
// result says why, and the stream ends.
const refuse = (sdk: TestSdk, message: string, result?: Schema.JsonObject) => {
  sdk.initialize = async () => {
    if (result) sdk.output.enqueue({ type: "result", subtype: "error_during_execution", ...result })
    sdk.output.close()
    return Promise.reject(new Error(message))
  }
}
const missing = "No conversation found with session ID: secret-id"
const resume = { ...openOptions, nativeSessionId: "secret-id" }

test("tells a lost conversation from every other failure to resume", (sdk, driver) =>
  Effect.gen(function* () {
    for (const [message, result, tag] of [
      [missing, { startup_failure_reason: "resume_target_not_found" }, "AgentSessionLost"],
      ["reworded", { startup_failure_reason: "resume_target_not_found" }, "AgentSessionLost"],
      // An older CLI gives no reason.
      [missing, {}, "AgentSessionLost"],
      [missing, undefined, "AgentSessionLost"],
      [missing, { startup_failure_reason: "worktree_unverified" }, "AgentError"],
      ["network", { startup_failure_reason: "org_verify_failed" }, "AgentError"],
      ["exited with code 1", undefined, "AgentError"]
    ] as const) {
      sdk.calls = []
      refuse(sdk, message, result)
      const error = yield* Effect.flip(Effect.scoped(driver.open(resume)))
      assert.equal(error._tag, tag, message)
      assert.ok(!JSON.stringify(error).includes("secret-id"))
      assert.equal(sdk.options.resume, "secret-id")
      // One attempt, and its process is ended. The manager decides what next.
      assert.deepEqual(sdk.calls, ["query", "close"])
    }
  }))

test("a conversation that is only out of reach is not lost", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.readable = false
    refuse(sdk, missing, { startup_failure_reason: "resume_target_not_found" })
    assert.equal((yield* Effect.flip(driver.open(resume)))._tag, "AgentError")
  }))

test("a new session cannot be lost", (sdk, driver) =>
  Effect.gen(function* () {
    refuse(sdk, missing, { startup_failure_reason: "resume_target_not_found" })
    assert.equal((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentError")
  }))

test("a CLI that hangs while resuming keeps the session", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.initialize = () => new Promise(() => {})
    const opening = yield* Effect.forkChild(Effect.flip(driver.open(resume)), {
      startImmediately: true
    })
    yield* TestClock.adjust("70 seconds")
    assert.equal((yield* Fiber.join(opening))._tag, "AgentError")
    assert.deepEqual(sdk.calls, ["query", "close"])
  }))

test("streams text and thoughts once, handles config and hides native ids", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const send = (event: unknown) =>
      sdk.output.enqueue({ type: "stream_event", session_id: "secret-id", event })
    sdk.output.enqueue({
      type: "system",
      subtype: "init",
      session_id: "secret-id",
      model: "opus",
      permissionMode: "plan"
    })
    send({ type: "message_start", message: { id: "reply" } })
    send({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "why" }
    })
    send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "he" } })
    send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "llo" } })
    sdk.output.enqueue({
      type: "assistant",
      message: {
        id: "reply",
        content: [
          { type: "thinking", thinking: "why" },
          { type: "text", text: "hello" },
          { type: "tool_use", id: "call", name: "Bash", input: { command: "echo secret-id" } }
        ]
      }
    })
    sdk.output.enqueue({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "call", content: "secret-id" }] }
    })
    sdk.output.enqueue({ type: "future" })
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.deepEqual(events[1], { type: "config_changed", config: { mode: "plan", model: "opus" } })
    assert.ok(!JSON.stringify(events.slice(1)).includes("secret-id"))
    assert.partialDeepStrictEqual(
      events.slice(2, 5),
      ["why", "he", "llo"].map((text) => ({ update: { content: { text } } }))
    )
    assert.partialDeepStrictEqual(events[5], {
      update: { kind: "execute", rawInput: { command: "echo [session]" } }
    })
    assert.partialDeepStrictEqual(events[6], {
      update: { status: "completed", rawOutput: "[session]" }
    })
  }))

test("an interrupt racing a natural result wins once, even before its receipt", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const receipt = Promise.withResolvers<undefined>()
    sdk.interrupt = () => {
      sdk.calls.push("interrupt")
      return receipt.promise
    }
    yield* session.interrupt
    yield* session.startTurn(turn)
    const fiber = yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    yield* session.interrupt
    sdk.output.enqueue(ok)
    sdk.output.enqueue(ok)
    sdk.output.close()
    const events: unknown[] = []
    yield* Effect.flip(
      Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event)))
    )
    receipt.resolve(undefined)
    yield* Fiber.join(fiber)
    assert.deepEqual(events, [{ type: "turn_ended", stopReason: "cancelled" }])
    assert.deepEqual(sdk.calls, ["query", "interrupt"])
  }))

test("exit during a turn emits its error then fails the stream", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.output.error(new Error("raw process detail"))
    const events: unknown[] = []
    const error = yield* Effect.flip(
      Stream.runForEach(session.events, (e) => Effect.sync(() => events.push(e)))
    )
    assert.ok(!error.message.includes("raw"))
    assert.partialDeepStrictEqual(events, [
      { type: "turn_ended", stopReason: "error", error: { code: 1 } }
    ])
    assert.equal((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
  }))

test("interrupt withdraws pending permission, rejects late approval and cancels the turn", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const answer = yield* Effect.forkChild(
      Effect.tryPromise({ try: () => sdk.ask(), catch: sdkFailure }),
      { startImmediately: true }
    )
    yield* session.interrupt
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.partialDeepStrictEqual(events, [
      { type: "permission_requested" },
      { type: "permission_withdrawn", toolCallId: "tool" },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
    if (events[0]?.type === "permission_requested")
      yield* events[0].answer({ outcome: "selected", optionId: "allow_once" })
    assert.partialDeepStrictEqual(yield* Fiber.join(answer), { behavior: "deny" })
  }))

test("interruption during initialization closes the partially opened process", (sdk, driver) =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<unknown>()
    sdk.initialize = () => pending.promise
    const opening = yield* Effect.forkChild(driver.open(openOptions), { startImmediately: true })
    yield* Fiber.interrupt(opening)
    assert.deepEqual(sdk.calls, ["query", "close"])
    pending.resolve({})
  }))

test("an interrupt that overtakes its prompt is repeated when the turn starts", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    yield* session.interrupt
    sdk.output.enqueue({ type: "command_lifecycle", state: "queued" })
    sdk.output.enqueue({ type: "command_lifecycle", state: "started" })
    sdk.output.enqueue({ type: "system", subtype: "init" })
    sdk.output.enqueue({
      type: "stream_event",
      event: { type: "message_start", message: { id: "a" } }
    })
    sdk.output.enqueue(ok)
    assert.deepEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
    assert.deepEqual(sdk.calls, ["query", ...Array.from({ length: 4 }, () => "interrupt")])
    // A turn nobody cancelled is left alone.
    yield* session.startTurn(turn)
    sdk.output.enqueue({ type: "system", subtype: "init" })
    sdk.output.enqueue(ok)
    assert.partialDeepStrictEqual((yield* untilEnd(session)).at(-1), { stopReason: "end_turn" })
    assert.equal(sdk.calls.length, 5)
  }))

test("a CLI that does not answer an interrupt ends the turn and fails the stream", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.interrupt = () => new Promise(() => {})
    const stopping = yield* Effect.forkChild(Effect.flip(session.interrupt), {
      startImmediately: true
    })
    yield* TestClock.adjust("15 seconds")
    assert.equal((yield* Fiber.join(stopping))._tag, "AgentError")
    const events: unknown[] = []
    yield* Effect.flip(
      Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event)))
    )
    assert.deepEqual(events, [{ type: "turn_ended", stopReason: "cancelled" }])
  }))

test("giving up on an interrupt request does not end the process", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.interrupt = () => new Promise(() => {})
    yield* Fiber.interrupt(yield* Effect.forkChild(session.interrupt, { startImmediately: true }))
    sdk.output.enqueue(ok)
    assert.deepEqual(yield* untilEnd(session), [{ type: "turn_ended", stopReason: "cancelled" }])
    assert.deepEqual(sdk.calls, ["query"])
  }))

test("the result of a turn the CLI started itself does not end the user's turn", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const { user_message_uuid: _, ...anonymous } = ok
    sdk.output.enqueue({ ...anonymous, origin: { kind: "task-notification" } })
    sdk.output.enqueue({ ...ok, user_message_uuid: "another" })
    sdk.output.enqueue({
      type: "assistant",
      message: { id: "reply", content: [{ type: "text", text: "mine" }] }
    })
    // Merged with a later message, the turn still answers this one.
    sdk.output.enqueue({
      ...ok,
      user_message_uuid: "another",
      user_message_uuids: [messageId, "another"]
    })
    assert.partialDeepStrictEqual(yield* untilEnd(session), [
      { update: { content: { text: "mine" } } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
    // A result that names no message, such as a fatal error, does end it.
    yield* session.startTurn(turn)
    sdk.output.enqueue({ type: "result", subtype: "error_during_execution", is_error: true })
    assert.partialDeepStrictEqual(yield* untilEnd(session), [{ stopReason: "error" }])
  }))

test("context waits for a prompt that runs the hook", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.output.enqueue(ok)
    yield* untilEnd(session)
    yield* session.startTurn({ messageId, prompt: turn.prompt })
    const hook = sdk.options.hooks?.UserPromptSubmit?.[0]?.hooks[0]
    if (!hook) return yield* sdkFailure()
    const input = {
      hook_event_name: "UserPromptSubmit",
      session_id: "",
      transcript_path: "",
      cwd: "/repo",
      prompt: ""
    } as const
    const deliver = Effect.tryPromise({
      try: (signal) => hook(input, undefined, { signal }),
      catch: sdkFailure
    })
    assert.match(JSON.stringify(yield* deliver), /not from the user: restarted/)
    assert.deepEqual(yield* deliver, {})
  }))

test("a config change that half fails is reported and can be retried", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.setMode = async () => Promise.reject(new Error("refused"))
    const next = { model: "sonnet", mode: "plan" }
    assert.equal((yield* Effect.flip(session.setConfig(next)))._tag, "AgentError")
    const first = yield* Stream.runCollect(Stream.take(session.events, 1))
    assert.deepEqual(first, [
      { type: "config_changed", config: { model: "sonnet", mode: "default" } }
    ])
    sdk.setMode = async () => ({ mode: "plan" })
    yield* session.setConfig(next)
    assert.deepEqual(sdk.calls, ["query", "sonnet", "plan", "plan"])
  }))

test("returns the mode the CLI is in, not the one it was asked for", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.setMode = async () => ({ mode: "acceptEdits" })
    assert.deepEqual(yield* session.setConfig({ mode: "plan" }), { mode: "acceptEdits" })
  }))

test("reports a config change that lands after it was given up on", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const reply = Promise.withResolvers<{ mode: "plan" }>()
    sdk.setMode = () => reply.promise
    const change = yield* Effect.forkChild(Effect.flip(session.setConfig({ mode: "plan" })), {
      startImmediately: true
    })
    yield* TestClock.adjust("15 seconds")
    assert.equal((yield* Fiber.join(change))._tag, "AgentError")
    reply.resolve({ mode: "plan" })
    assert.deepEqual(yield* Stream.runCollect(Stream.take(session.events, 1)), [
      { type: "config_changed", config: { mode: "plan" } }
    ])
  }))

test("idle process exit fails the stream without inventing a turn", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.output.close()
    const events: unknown[] = []
    const error = yield* Effect.flip(
      Stream.runForEach(session.events, (e) => Effect.sync(() => events.push(e)))
    )
    assert.equal(error._tag, "AgentError")
    assert.deepEqual(events, [])
  }))
