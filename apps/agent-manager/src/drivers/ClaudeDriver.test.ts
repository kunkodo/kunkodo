import assert from "node:assert/strict"
import type { CanUseTool, SDKUserMessage, Query } from "@anthropic-ai/claude-agent-sdk"
import { it } from "@effect/vitest"
import { AgentError, UserMessageId, type AgentStatus } from "@kunkodo/protocol"
import { Effect, Fiber, type Scope, Stream } from "effect"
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
  options!: Parameters<ClaudeSdk["query"]>[0]["options"]
  output!: ReadableStreamDefaultController<unknown>
  inputs: SDKUserMessage[] = []
  calls: string[] = []
  initialize = async (): Promise<unknown> => ({})
  interrupt: Query["interrupt"] = async () => {
    this.calls.push("interrupt")
    return undefined
  }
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
      setPermissionMode: async (mode) => {
        this.calls.push(mode)
        return { mode }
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
        assert.partialDeepStrictEqual(sdk.inputs[0], {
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
          hookSpecificOutput: { additionalContext: "Kunkodo Agent Manager notice: restarted" }
        })
        sdk.output.enqueue({ ...ok, session_id: "first-id" })
        assert.deepEqual((yield* untilEnd(session))[0], {
          type: "native_session_id",
          nativeSessionId: "first-id"
        })
        yield* session.setConfig({ model: "sonnet", mode: "plan" })
        yield* session.startTurn(turn)
        sdk.output.enqueue({ ...ok, session_id: "second-id" })
        assert.deepEqual((yield* untilEnd(session))[0], {
          type: "native_session_id",
          nativeSessionId: "second-id"
        })
        assert.equal(sdk.inputs.length, 2)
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

test("does not fall back to a new session on failed resume or leak its id", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.initialize = async () => Promise.reject(new Error("missing secret-id"))
    const error = yield* Effect.flip(driver.open({ ...openOptions, nativeSessionId: "secret-id" }))
    assert.equal(error._tag, "AgentError")
    assert.ok(!error.message.includes("secret-id"))
    assert.equal(sdk.options.resume, "secret-id")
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
    assert.deepEqual(events, [
      { type: "update", update: { sessionUpdate: "usage_update" } },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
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
      { type: "update" },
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

test("an interrupt that misses a queued command is retried when its turn starts", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.interrupt = async () => {
      sdk.calls.push("interrupt")
      return { still_queued: [messageId] }
    }
    yield* session.startTurn(turn)
    yield* session.interrupt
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
    assert.deepEqual(sdk.calls, ["query", "interrupt", "interrupt"])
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
