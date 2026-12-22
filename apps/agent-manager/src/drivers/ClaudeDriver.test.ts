import type { CanUseTool, SDKUserMessage, Query } from "@anthropic-ai/claude-agent-sdk"
import { assert, it } from "@effect/vitest"
import { AgentError, SessionId, UserMessageId, type AgentStatus } from "@kunkodo/protocol"
import { Effect, Exit, Fiber, Redacted, type Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { setImmediate } from "node:timers/promises"
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import type { AgentDriver, DriverEvent, DriverSession, DriverTurn } from "../AgentDriver.ts"
import { ownId } from "./NativeIds.ts"
import { eventTrustRule, kunkodoInstructions } from "../AgentMcp.ts"
import { ClaudeDriver, type ClaudeSdk } from "./ClaudeDriver.ts"
import { partialDeepStrictEqual } from "../test/PartialDeepStrictEqual.ts"

const messageId = UserMessageId.make("019bad50-1234-7000-8000-000000000000")
const turn: DriverTurn = {
  messageId,
  prompt: [
    { type: "text", text: "hello" },
    { type: "resource_link", name: "a", uri: "file:///a" }
  ],
  context: "restarted"
}
const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const kunkodo = { url: "http://127.0.0.1:7420/mcp", token: Redacted.make("session-token") }
const openOptions = { sessionId, cwd: "/repo", config: { mode: "default" }, kunkodo }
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
  endLeftovers = () => Effect.void
  /** Transcripts of the session on disk, or undefined when they cannot be read. */
  transcripts: number | undefined = 0
  findTranscripts = (_id: string, cwd: string) => {
    assert.strictEqual(cwd, "/repo")
    return Effect.succeed(this.transcripts)
  }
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
  /** What the CLI says about itself at the start. */
  handshake: object = {}
  initialize = async (): Promise<unknown> => this.handshake
  /** Never reads a prompt. */
  deaf = false
  /**
   * What it says of a prompt it has read. Like the CLI, it says at once that it
   * has it and that it starts on it. An older one says nothing, and a test can
   * say it itself.
   */
  tells: "all" | "nothing" = "all"
  lifecycle(state: string, command_uuid: string = messageId) {
    this.output.enqueue({ type: "command_lifecycle", state, command_uuid })
  }
  interrupt: Query["interrupt"] = async () => {
    this.calls.push("interrupt")
    return undefined
  }
  setModel = async (): Promise<void> => {}
  setMode: Query["setPermissionMode"] = async (mode) => ({ mode })
  /** Runs right after the CLI has confirmed a mode. */
  afterMode = () => {}
  /** What `sayModes` puts in front of a control message that names a mode. */
  said(mode: string | undefined, more: Schema.JsonObject = {}) {
    if (mode) this.output.enqueue({ type: "kunkodo_mode", mode, ...more })
  }
  reports(permissionMode: string) {
    this.output.enqueue({ type: "system", subtype: "status", permissionMode })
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
      if (this.deaf) return
      for await (const input of prompt) {
        this.inputs.push(input)
        if (this.tells === "nothing") continue
        this.lifecycle("queued")
        this.lifecycle("started")
      }
    }
    void read()
    return {
      [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
      initializationResult: this.initialize,
      interrupt: () => this.interrupt(),
      setPermissionMode: async (mode) => {
        this.calls.push(mode)
        const answer = await this.setMode(mode)
        this.said(answer?.mode, { confirmed: true })
        this.afterMode()
        return answer
      },
      setModel: (model) => {
        this.calls.push(model ?? "default")
        return this.setModel()
      },
      mcpServerStatus: async () => {
        this.calls.push("mcpServerStatus")
        return (this.mcpStatuses.shift() ?? []) as never
      },
      close: () => {
        this.calls.push("close")
      }
    }
  }
  /** What the CLI answers when asked about its MCP servers, once each. */
  mcpStatuses: Array<ReadonlyArray<{ name: string; status: string }>> = []
  /** Runs the driver's hook for a prompt, as the CLI does before a turn. */
  hook(input: { session_id?: string; permission_mode?: string } = {}) {
    const hook = this.options.hooks?.UserPromptSubmit?.[0]?.hooks[0]
    assert.ok(hook)
    this.said(input.permission_mode, { session_id: input.session_id ?? "" })
    return hook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "",
        transcript_path: "",
        cwd: "/repo",
        prompt: "hello",
        ...input
      },
      undefined,
      { signal: new AbortController().signal }
    )
  }
  ask(
    opts: Partial<Parameters<CanUseTool>[2]> = {},
    name = "Bash",
    input: Record<string, unknown> = { command: "ls" }
  ) {
    return this.options.canUseTool(name, input, {
      toolUseID: "tool",
      requestId: "request",
      signal: new AbortController().signal,
      ...opts
    })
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
        partialDeepStrictEqual(sdk.options, {
          pathToClaudeCodeExecutable: status.path,
          settingSources: ["user", "project", "local"],
          permissionMode: "default",
          includePartialMessages: true
        })
        yield* session.startTurn(turn)
        partialDeepStrictEqual((yield* sdk.received(1))[0], {
          uuid: messageId,
          origin: { kind: "human" },
          message: {
            content: [
              { type: "text", text: "hello" },
              { type: "text", text: "a (file:///a)" }
            ]
          }
        })
        const context = yield* Effect.promise(() => sdk.hook())
        partialDeepStrictEqual(context, {
          hookSpecificOutput: {
            additionalContext:
              "This notice is from the Kunkodo Agent Manager, not from the user: restarted"
          }
        })
        sdk.output.enqueue({ ...ok, session_id: "first-id" })
        assert.deepStrictEqual((yield* untilEnd(session))[0], {
          type: "native_session_id",
          nativeSessionId: "first-id"
        })
        const next = { model: "sonnet", mode: "plan" }
        assert.deepStrictEqual(yield* session.setConfig(next), next)
        yield* session.startTurn(turn)
        sdk.output.enqueue({ ...ok, session_id: "second-id" })
        assert.deepStrictEqual((yield* untilEnd(session)).slice(0, 3), [
          { type: "config_changed", config: { model: "sonnet", mode: "default" } },
          { type: "config_changed", config: next },
          { type: "native_session_id", nativeSessionId: "second-id" }
        ])
        assert.strictEqual((yield* sdk.received(2)).length, 2)
      })
    )
    assert.deepStrictEqual(sdk.calls, ["query", "sonnet", "plan", "close"])
  }))

test("lists the modes it takes, and says which of them loosen permissions", (_, driver) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(
      driver.modes.map(({ id, loosens }) => [id, loosens]),
      [
        ["default", false],
        ["acceptEdits", true],
        // Where there is an `auto` mode, the classifier lets commands run.
        ["plan", true],
        // It refuses what the engineer's own rules do not allow.
        ["dontAsk", false],
        ["auto", true],
        ["bypassPermissions", true]
      ]
    )
    for (const { id, name, description } of driver.modes) {
      assert.strictEqual(yield* driver.validateConfig({ mode: id }), undefined)
      assert.ok(name && description, id)
      // No promise that the engineer is asked: their own rules and hooks can
      // allow a call in every mode that asks (decision 0017).
      assert.notMatch(description, /\b(each|every|always|nothing|anything)\b/i, id)
    }
    for (const id of ["default", "acceptEdits", "plan", "dontAsk"]) {
      const mode = driver.modes.find((offered) => offered.id === id)
      assert.match(mode?.description ?? "", /[Yy]our own Claude Code rules (and|or) hooks/, id)
    }
    // What a session gets when nobody chose: a mode that asks.
    assert.strictEqual(driver.defaultConfig.mode, "default")
    assert.deepStrictEqual(
      driver.fallbackModels.map(({ id }) => id),
      ["sonnet", "opus", "haiku"]
    )
    for (const { id } of driver.fallbackModels)
      assert.strictEqual(yield* driver.validateConfig({ mode: "default", model: id }), undefined)
  }))

test("rejects unknown modes and broken model names before control requests", (_, driver) =>
  Effect.gen(function* () {
    assert.strictEqual(
      (yield* Effect.flip(driver.validateConfig({ mode: "yolo" }))).configId,
      "mode"
    )
    assert.strictEqual(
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
      assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, tag)
    }
    assert.deepStrictEqual(sdk.calls, [])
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

test("names no model for a new session, and gives a resumed one the model it was on", (sdk, driver) =>
  Effect.gen(function* () {
    // A first start: Claude Code takes its own (the engineer's setting).
    yield* Effect.scoped(driver.open(openOptions))
    assert.ok(!("model" in sdk.options))
    // The process after: the model the session's config kept.
    yield* Effect.scoped(driver.open({ ...resume, config: { mode: "default", model: "opus" } }))
    assert.strictEqual(sdk.options.resume, "secret-id")
    assert.strictEqual(sdk.options.model, "opus")
  }))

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
      assert.strictEqual(error._tag, tag, message)
      assert.ok(!JSON.stringify(error).includes("secret-id"))
      assert.strictEqual(sdk.options.resume, "secret-id")
      // One attempt, and its process is ended. The manager decides what next.
      assert.deepStrictEqual(sdk.calls, ["query", "close"])
    }
  }))

test("a conversation that is on disk, or out of reach, is not lost", (sdk, driver) =>
  Effect.gen(function* () {
    for (const [transcripts, message] of [
      [undefined, /Could not resume/],
      [1, /still there/],
      [2, /2 copies/]
    ] as const) {
      sdk.transcripts = transcripts
      refuse(sdk, missing, { startup_failure_reason: "resume_target_not_found" })
      const error = yield* Effect.flip(driver.open(resume))
      assert.strictEqual(error._tag, "AgentError")
      assert.match("message" in error ? error.message : "", message)
      assert.ok(!JSON.stringify(error).includes("secret-id"))
    }
  }))

test("a new session cannot be lost", (sdk, driver) =>
  Effect.gen(function* () {
    refuse(sdk, missing, { startup_failure_reason: "resume_target_not_found" })
    assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentError")
  }))

test("a CLI that hangs while resuming keeps the session", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.initialize = () => new Promise(() => {})
    const opening = yield* Effect.forkChild(Effect.flip(driver.open(resume)), {
      startImmediately: true
    })
    yield* TestClock.adjust("70 seconds")
    assert.strictEqual((yield* Fiber.join(opening))._tag, "AgentError")
    assert.deepStrictEqual(sdk.calls, ["query", "close"])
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
    assert.deepStrictEqual(events[1], {
      type: "config_changed",
      config: { mode: "plan", model: "opus" }
    })
    assert.ok(!JSON.stringify(events.slice(1)).includes("secret-id"))
    partialDeepStrictEqual(
      events.slice(2, 5),
      ["why", "he", "llo"].map((text) => ({ update: { content: { text } } }))
    )
    partialDeepStrictEqual(events[5], {
      update: { kind: "execute", rawInput: { command: "echo [session]" } }
    })
    partialDeepStrictEqual(events[6], {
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
    yield* startUnsaid(sdk, session)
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
    assert.deepStrictEqual(events, [{ type: "turn_ended", stopReason: "cancelled" }])
    assert.deepStrictEqual(sdk.calls, ["query", "interrupt"])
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
    partialDeepStrictEqual(events, [
      { type: "turn_ended", stopReason: "error", error: { code: 1 } }
    ])
    assert.strictEqual((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
  }))

test("interrupt withdraws pending permission, rejects late approval and cancels the turn", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const answer = yield* Effect.forkChild(
      Effect.tryPromise({ try: () => sdk.ask(), catch: sdkFailure }),
      { startImmediately: true }
    )
    yield* settle
    yield* session.interrupt
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    partialDeepStrictEqual(events, [
      { type: "permission_requested" },
      { type: "permission_withdrawn", toolCallId: ownId("tool") },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
    if (events[0]?.type === "permission_requested")
      yield* events[0].answer({ outcome: "selected", optionId: "allow_once" })
    partialDeepStrictEqual(yield* Fiber.join(answer), { behavior: "deny" })
  }))

test("interruption during initialization closes the partially opened process", (sdk, driver) =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<unknown>()
    sdk.initialize = () => pending.promise
    const opening = yield* Effect.forkChild(driver.open(openOptions), { startImmediately: true })
    yield* Fiber.interrupt(opening)
    assert.deepStrictEqual(sdk.calls, ["query", "close"])
    pending.resolve({})
  }))

test("an interrupt that overtakes its prompt is repeated when the turn starts", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* startUnsaid(sdk, session)
    yield* session.interrupt
    sdk.output.enqueue({ type: "command_lifecycle", state: "queued" })
    sdk.output.enqueue({ type: "command_lifecycle", state: "started" })
    sdk.output.enqueue({ type: "system", subtype: "init" })
    sdk.output.enqueue({
      type: "stream_event",
      event: { type: "message_start", message: { id: "a" } }
    })
    sdk.output.enqueue(ok)
    assert.deepStrictEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
    assert.deepStrictEqual(sdk.calls, ["query", ...Array.from({ length: 4 }, () => "interrupt")])
    // A turn nobody cancelled is left alone.
    yield* startUnsaid(sdk, session)
    sdk.output.enqueue({ type: "system", subtype: "init" })
    sdk.output.enqueue(ok)
    partialDeepStrictEqual((yield* untilEnd(session)).at(-1), { stopReason: "end_turn" })
    assert.strictEqual(sdk.calls.length, 5)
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
    assert.strictEqual((yield* Fiber.join(stopping))._tag, "AgentError")
    const events: unknown[] = []
    yield* Effect.flip(
      Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event)))
    )
    assert.deepStrictEqual(events, [
      { type: "retired" },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
  }))

test("giving up on an interrupt request does not end the process", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.interrupt = () => new Promise(() => {})
    yield* Fiber.interrupt(yield* Effect.forkChild(session.interrupt, { startImmediately: true }))
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "turn_ended", stopReason: "cancelled" }
    ])
    assert.deepStrictEqual(sdk.calls, ["query"])
  }))

test("the result of a turn the CLI started itself does not end the user's turn", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* startUnsaid(sdk, session)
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
    partialDeepStrictEqual(yield* untilEnd(session), [
      { update: { content: { text: "mine" } } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
    // A result that names no message, such as a fatal error, does end it.
    yield* startUnsaid(sdk, session)
    sdk.output.enqueue({ type: "result", subtype: "error_during_execution", is_error: true })
    partialDeepStrictEqual(yield* untilEnd(session), [{ stopReason: "error" }])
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
    assert.deepStrictEqual(yield* deliver, {})
  }))

test("a config change that half fails is reported and can be retried", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.setMode = async () => Promise.reject(new Error("refused"))
    const next = { model: "sonnet", mode: "plan" }
    assert.strictEqual((yield* Effect.flip(session.setConfig(next)))._tag, "AgentError")
    const first = yield* Stream.runCollect(Stream.take(session.events, 1))
    assert.deepStrictEqual(first, [
      { type: "config_changed", config: { model: "sonnet", mode: "default" } }
    ])
    sdk.setMode = async () => ({ mode: "plan" })
    yield* session.setConfig(next)
    assert.deepStrictEqual(sdk.calls, ["query", "sonnet", "plan", "plan"])
  }))

test("returns the mode the CLI is in, not the one it was asked for", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.setMode = async () => ({ mode: "acceptEdits" })
    assert.deepStrictEqual(yield* session.setConfig({ mode: "plan" }), { mode: "acceptEdits" })
  }))

test("says nothing of a change that lands after the process was given up", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const reply = Promise.withResolvers<{ mode: "plan" }>()
    sdk.setMode = () => reply.promise
    const change = yield* Effect.forkChild(Effect.flip(session.setConfig({ mode: "plan" })), {
      startImmediately: true
    })
    yield* TestClock.adjust("15 seconds")
    assert.strictEqual((yield* Fiber.join(change))._tag, "AgentError")
    reply.resolve({ mode: "plan" })
    yield* settle
    assert.deepStrictEqual((yield* untilFailure(session)).events, [])
  }))

test("a message from before a change was confirmed does not undo it", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.setMode = async (mode) => {
      sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "default" })
      return { mode }
    }
    assert.deepStrictEqual(yield* session.setConfig({ mode: "plan" }), { mode: "plan" })
    // So this is a change, and not skipped as one that is in effect.
    yield* session.setConfig({ mode: "default" })
    assert.deepStrictEqual(sdk.calls, ["query", "plan", "default"])
  }))

test("a change ends in the mode the CLI named last, whatever is handled first", (sdk, driver) =>
  Effect.gen(function* () {
    const reports = [undefined, "auto", "acceptEdits", "plan", "default"]
    const sweep = ["default", "auto"].flatMap((to) =>
      reports.flatMap((before) => reports.map((during) => ({ to, before, during })))
    )
    for (const { to, before, during } of sweep)
      for (const after of reports)
        for (const late of after ? [false, true] : [false]) {
          const which = JSON.stringify({ to, before, during, after, late })
          const session = yield* driver.open({ ...openOptions, config: { mode: "plan" } })
          // The mode the CLI really is in.
          let actual = "plan"
          const report = (mode: string | undefined) => {
            if (!mode) return
            actual = mode
            sdk.reports(mode)
          }
          let first = true
          sdk.setMode = async (mode) => {
            if (first) report(during)
            actual = mode
            return { mode }
          }
          sdk.afterMode = () => {
            if (first && late) queueMicrotask(() => report(after))
            else if (first) report(after)
            first = false
          }
          report(before)
          const taken = yield* session.setConfig({ mode: to })
          yield* session.startTurn(turn)
          sdk.output.enqueue(ok)
          const modes = (yield* untilEnd(session)).flatMap((event) =>
            event.type === "config_changed" ? [event.config.mode] : []
          )
          // Restoring can take the driver more than this one change.
          assert.strictEqual(modes.at(-1) ?? "plan", actual, which)
          // Only the user's choice leads there, and what the CLI says after it
          // has confirmed that may lead away again.
          assert.strictEqual(
            actual === "auto",
            to === "auto" && (after ?? "auto") === "auto",
            which
          )
          assert.strictEqual(taken.mode, actual, which)
        }
  }))

test("gives up a process whose answer to a change never showed in its output", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.said = () => {}
    assert.strictEqual((yield* Effect.flip(session.setConfig({ mode: "plan" })))._tag, "AgentError")
    assert.deepStrictEqual((yield* untilFailure(session)).events, [])
  }))

test("knows the default mode by its other name", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.handshake = { current_permission_mode: "manual" }
    const session = yield* driver.open(openOptions)
    yield* session.setConfig({ mode: "plan" })
    // The SDK translates it in its answer, and nowhere else.
    sdk.setMode = async () => {
      sdk.said("manual", { confirmed: true })
      sdk.said = () => {}
      return { mode: "default" }
    }
    assert.deepStrictEqual(yield* session.setConfig({ mode: "default" }), { mode: "default" })
    yield* session.startTurn(turn)
    sdk.reports("manual")
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "config_changed", config: { mode: "plan" } },
      { type: "config_changed", config: { mode: "default" } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
    assert.deepStrictEqual(sdk.calls, ["query", "plan", "default"])
  }))

test("a report that follows a hook's counts, not what the hook said", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const hook = sdk.hook({ permission_mode: "plan" })
    sdk.reports("acceptEdits")
    yield* Effect.promise(() => hook)
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "config_changed", config: { mode: "plan" } },
      { type: "config_changed", config: { mode: "acceptEdits" } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  }))

test("a mode that is not offered, reported during a change, is set back after it", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const reply = Promise.withResolvers<void>()
    sdk.setModel = () => reply.promise
    const change = yield* Effect.forkChild(session.setConfig({ mode: "default", model: "opus" }), {
      startImmediately: true
    })
    sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "auto" })
    yield* settle
    assert.deepStrictEqual(sdk.calls, ["query", "opus"])
    reply.resolve()
    assert.deepStrictEqual(yield* Fiber.join(change), { mode: "default", model: "opus" })
    assert.deepStrictEqual(sdk.calls, ["query", "opus", "default"])
    // What a change itself is answered with counts as a report too.
    sdk.setMode = async (mode) => ({ mode: mode === "plan" ? "auto" : mode })
    assert.deepStrictEqual(yield* session.setConfig({ mode: "plan", model: "opus" }), {
      mode: "default",
      model: "opus"
    })
    assert.deepStrictEqual(sdk.calls.slice(3), ["plan", "default"])
  }))

// ── The modes that only the user chooses ────────────────────────────────────

const unasked = ["auto", "bypassPermissions"] as const
/** What the CLI answers when it was not started for full access. */
const notLaunched =
  "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions"
const disabled = (mode: string) =>
  `Cannot set permission mode to ${mode}: it is disabled by settings`
/** Has the CLI refuse some modes, in its own words. */
const refusing = (sdk: TestSdk, refusals: Record<string, string>) => {
  sdk.setMode = async (mode) => {
    const refusal = refusals[mode]
    if (refusal !== undefined) throw new Error(refusal)
    return { mode }
  }
}
const configs = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((e) => (e.type === "config_changed" ? [e.config.mode] : []))
const noticed = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((e) =>
    e.type === "update" && e.update.sessionUpdate === "notice" ? [e.update.title] : []
  )
/** Notices whole, as the engineer reads them. */
const noticeTexts = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((e) =>
    e.type === "update" && e.update.sessionUpdate === "notice"
      ? [{ title: e.update.title, description: e.update.description }]
      : []
  )
/** What the engineer sees each mode called: never the id. */
const named: Record<string, string> = {
  default: "Ask",
  acceptEdits: "Accept edits",
  plan: "Plan",
  dontAsk: "Don't ask",
  auto: "Auto",
  bypassPermissions: "Full access"
}

test("takes the modes that ask nobody when the user chooses them", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of unasked) {
      assert.strictEqual(yield* driver.validateConfig({ mode }), undefined)
      // By the config that a session starts with.
      const session = yield* driver.open({ ...openOptions, config: { mode } })
      assert.strictEqual(sdk.options.permissionMode, mode)
      yield* session.startTurn(turn)
      sdk.output.enqueue({ type: "system", subtype: "init", permissionMode: mode })
      sdk.output.enqueue(ok)
      assert.deepStrictEqual(yield* untilEnd(session), [
        { type: "turn_ended", stopReason: "end_turn" }
      ])
      // And back, at once.
      assert.deepStrictEqual(yield* session.setConfig({ mode: "default" }), { mode: "default" })
      assert.deepStrictEqual(yield* session.setConfig({ mode }), { mode })
      yield* session.startTurn(turn)
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      assert.deepStrictEqual(configs(events), ["default", mode])
      assert.strictEqual(events.length, 3)
    }
  }))

test("a mode that asks nobody is undone when the user did not choose it", (sdk, driver) =>
  Effect.gen(function* () {
    const others = { auto: "bypassPermissions", bypassPermissions: "auto" } as const
    for (const mode of unasked)
      for (const from of ["default", "plan", others[mode]] as const)
        for (const how of ["init", "status", "hook"]) {
          const which = `${from} to ${mode} by ${how}`
          const session = yield* driver.open({ ...openOptions, config: { mode: from } })
          yield* session.startTurn(turn)
          sdk.calls = []
          if (how === "hook") yield* Effect.promise(() => sdk.hook({ permission_mode: mode }))
          else sdk.output.enqueue({ type: "system", subtype: how, permissionMode: mode })
          sdk.output.enqueue(ok)
          const events = yield* untilEnd(session)
          assert.deepStrictEqual(sdk.calls, [from], which)
          assert.deepStrictEqual(configs(events), [], which)
          assert.deepStrictEqual(noticed(events), [
            `Claude Code switched to the permission mode "${named[mode]}", which you did not choose. It is back in "${named[from]}".`
          ])
        }
  }))

test("a choice counts once: what comes after it is undone", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of unasked) {
      const session = yield* driver.open({ ...openOptions, config: { mode: "bypassPermissions" } })
      yield* session.setConfig({ mode })
      yield* session.setConfig({ mode: "default" })
      yield* session.startTurn(turn)
      sdk.reports(mode)
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      assert.strictEqual(configs(events).at(-1), "default")
      assert.strictEqual(noticed(events).length, 1)
      // Nor does a choice count that the CLI refused.
      refusing(sdk, { [mode]: disabled(mode) })
      yield* Effect.flip(session.setConfig({ mode }))
      refusing(sdk, {})
      yield* session.startTurn(turn)
      sdk.reports(mode)
      sdk.output.enqueue(ok)
      const after = yield* untilEnd(session)
      assert.deepStrictEqual([configs(after), noticed(after).length], [[], 1])
    }
  }))

test("only a process that is opened for full access may go there", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["default", "acceptEdits", "plan", "dontAsk", "auto"]) {
      yield* driver.open({ ...openOptions, config: { mode } })
      assert.ok(!("allowDangerouslySkipPermissions" in sdk.options), mode)
    }
    yield* driver.open({ ...openOptions, config: { mode: "bypassPermissions" } })
    assert.strictEqual(sdk.options.allowDangerouslySkipPermissions, true)
  }))

test("a change to full access waits for a new process", (sdk, driver) =>
  Effect.gen(function* () {
    const full = { mode: "bypassPermissions" }
    refusing(sdk, { bypassPermissions: notLaunched })
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    assert.deepStrictEqual(yield* session.setConfig(full), full)
    assert.deepStrictEqual(yield* session.setConfig(full), full)
    // The running turn goes on in the mode it has, and this is not news.
    sdk.reports("default")
    sdk.output.enqueue(says("still here"))
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(
      events.map((e) => e.type),
      ["config_changed", "retired", "update", "update", "turn_ended"]
    )
    assert.deepStrictEqual([configs(events), texts(events)], [[full.mode], ["still here"]])
    assert.deepStrictEqual(noticed(events), ["The change applies from the next turn"])
    assert.match((yield* Effect.flip(session.startTurn(turn))).message, /new process/)
    assert.strictEqual(sdk.inputs.length, 1)
    // The user thinks again. The process stays retired.
    assert.deepStrictEqual(yield* session.setConfig({ mode: "default" }), { mode: "default" })
    assert.deepStrictEqual(yield* session.setConfig({ mode: "plan" }), { mode: "plan" })
    assert.deepStrictEqual(yield* session.setConfig(full), full)
    yield* Effect.flip(session.startTurn(turn))
    sdk.output.close()
    const rest = (yield* untilFailure(session)).events
    assert.deepStrictEqual(configs(rest), ["default", "plan", full.mode])
    assert.strictEqual(rest.length, 3)
  }))

test("keeps the mode when the next one is ruled out, and says so in fixed words", (sdk, driver) =>
  Effect.gen(function* () {
    refusing(sdk, { auto: disabled("auto"), bypassPermissions: disabled("bypassPermissions") })
    const session = yield* driver.open({ ...openOptions, config: { mode: "acceptEdits" } })
    for (const mode of unasked) {
      const error = yield* Effect.flip(session.setConfig({ mode }))
      assert.ok(error._tag === "AgentError")
      assert.match(error.message, /does not allow .* here\..*rule it out/)
      assert.ok(!error.message.includes("Cannot set"))
    }
    yield* session.startTurn(turn)
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  }))

test("returns the mode that is left when a new model rules out the old one", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "auto" } })
    sdk.setModel = async () => sdk.reports("default")
    const kept = { mode: "default", model: "old" }
    assert.deepStrictEqual(yield* session.setConfig({ mode: "auto", model: "old" }), kept)
    assert.deepStrictEqual(sdk.calls, ["query", "old"])
  }))

test("does not open in a mode that is ruled out, and says so in fixed words", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of unasked)
      // The CLI starts in another one, which can be the one the engineer prefers.
      for (const instead of ["default", "auto", "bypassPermissions"]) {
        if (instead === mode) continue
        sdk.handshake = { current_permission_mode: instead }
        refusing(sdk, { [mode]: disabled(mode) })
        const error = yield* Effect.flip(driver.open({ ...openOptions, config: { mode } }))
        assert.ok(error._tag === "AgentError")
        assert.match(error.message, /does not allow .* here\..*Choose another mode/)
        assert.strictEqual(sdk.calls.at(-1), "close")
      }
  }))

test("says that full access does not start as root", (sdk, driver) =>
  Effect.gen(function* () {
    const { getuid } = process
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (getuid) process.getuid = getuid
      })
    )
    refuse(sdk, "Claude Code process exited with code 1")
    for (const [uid, mode, says] of [
      [0, "bypassPermissions", true],
      [0, "default", false],
      [501, "bypassPermissions", false]
    ] as const) {
      process.getuid = () => uid
      const error = yield* Effect.flip(driver.open({ ...openOptions, config: { mode } }))
      assert.ok(error._tag === "AgentError")
      assert.strictEqual(error.message.includes("as root"), says)
    }
  }))

// ── Plans ───────────────────────────────────────────────────────────────────

/** Has Claude hand in a plan, and takes what the session reports up to the request. */
const submitPlan = Effect.fnUntraced(function* (sdk: TestSdk, session: DriverSession) {
  const answer = yield* asked(sdk, { requiresUserInteraction: true } as object, "ExitPlanMode")
  const events = yield* Stream.runCollect(
    Stream.takeUntil(session.events, (e) => e.type === "permission_requested")
  )
  const request = events.at(-1)
  if (request?.type !== "permission_requested") return assert.fail("not asked")
  return { answer, events, request, modes: request.options.slice(1).map((o) => o.optionId) }
})
const inPlan = { ...openOptions, config: { mode: "plan" } }
const openIn = (driver: AgentDriver, mode: string) =>
  driver.open({ ...openOptions, config: { mode } })

/** What every approval is, whatever mode was chosen with it. */
const approval = {
  behavior: "allow",
  updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }]
}

test("a plan's mode is asked for once the CLI has left plan mode", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["default", "acceptEdits", ...unasked] as const) {
      const session = yield* openIn(driver, "bypassPermissions")
      yield* session.setConfig({ mode: "plan" })
      yield* session.startTurn(turn)
      const { answer, request } = yield* submitPlan(sdk, session)
      sdk.calls = []
      yield* request.answer({ outcome: "selected", optionId: mode })
      assert.deepStrictEqual<unknown>(yield* Fiber.join(answer), approval)
      // The CLI can put the approval's mode in the place of one asked for now.
      sdk.reports("default")
      yield* settle
      assert.deepStrictEqual(sdk.calls, [])
      leavePlan(sdk, "default")
      yield* settle
      assert.deepStrictEqual(sdk.calls, [mode])
      sdk.reports(mode)
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      assert.deepStrictEqual(
        [configs(events), noticed(events)],
        [mode === "default" ? [mode] : ["default", mode], []]
      )
    }
  }))

test("stays in the mode that asks when a plan's other one is ruled out, and says so", (sdk, driver) =>
  Effect.gen(function* () {
    for (const [mode, title, why] of [
      [
        "auto",
        'The mode "Auto" is not available here',
        'Claude Code does not allow the mode "Auto" here. Its settings, your organization, your plan or the model rule it out.'
      ],
      [
        "bypassPermissions",
        "Full access is not available here",
        "Claude Code does not allow full access here. Its settings or your organization rule it out."
      ],
      [
        "acceptEdits",
        'The mode "Accept edits" is not available here',
        'Claude Code did not take the mode "Accept edits".'
      ]
    ] as const) {
      const session = yield* openIn(driver, "bypassPermissions")
      yield* session.setConfig({ mode: "plan" })
      refusing(sdk, { [mode]: disabled(mode) })
      yield* session.startTurn(turn)
      const { request } = yield* submitPlan(sdk, session)
      yield* request.answer({ outcome: "selected", optionId: mode })
      leavePlan(sdk, "default")
      yield* settle
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      assert.deepStrictEqual(
        [configs(events), noticeTexts(events)],
        [
          ["default"],
          [{ title, description: `Claude asks before each edit and command instead. ${why}` }]
        ]
      )
      assert.ok(!JSON.stringify(events).includes("Cannot set"))
      refusing(sdk, {})
    }
    // Without an answer, nobody can say what the CLI is in.
    const session = yield* driver.open(inPlan)
    sdk.setMode = never
    yield* session.startTurn(turn)
    const { request } = yield* submitPlan(sdk, session)
    yield* request.answer({ outcome: "selected", optionId: "auto" })
    leavePlan(sdk, "default")
    yield* settle
    yield* TestClock.adjust("15 seconds")
    const { events } = yield* untilFailure(session)
    assert.deepStrictEqual(configs(events), ["default"])
    partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
  }))

test("asks for no mode after a plan whose approval did not go through", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(inPlan)
    yield* session.startTurn(turn)
    const { request } = yield* submitPlan(sdk, session)
    sdk.calls = []
    yield* request.answer({ outcome: "selected", optionId: "auto" })
    const content = [{ type: "tool_result", tool_use_id: "tool", is_error: true, content: "No." }]
    sdk.output.enqueue({ type: "user", message: { content } })
    yield* settle
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(configs(yield* untilEnd(session)), [])
    assert.deepStrictEqual(sdk.calls, [])
  }))

test("approving a plan into one mode allows no other", (sdk, driver) =>
  Effect.gen(function* () {
    for (const [optionId, then, kept] of [
      ["default", "auto", "default"],
      ["acceptEdits", "bypassPermissions", "acceptEdits"],
      ["auto", "bypassPermissions", "auto"],
      ["reject_once", "auto", "plan"]
    ] as const) {
      const session = yield* driver.open(inPlan)
      yield* session.startTurn(turn)
      const { request } = yield* submitPlan(sdk, session)
      yield* request.answer({ outcome: "selected", optionId })
      if (kept !== "plan") leavePlan(sdk, kept === "auto" ? "default" : kept)
      yield* settle
      sdk.reports(then)
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      assert.strictEqual(configs(events).at(-1) ?? "plan", kept)
      assert.match(
        noticed(events).join(),
        new RegExp(`"${named[then]}", which you did not.*"${named[kept]}"`)
      )
    }
  }))

test("offers full access after a plan only where the session came from it", (sdk, driver) =>
  Effect.gen(function* () {
    const offered = Effect.fnUntraced(function* (
      session: DriverSession,
      more: Effect.Effect<unknown, unknown> = Effect.void
    ) {
      yield* session.startTurn(turn)
      yield* more
      const { modes, request } = yield* submitPlan(sdk, session)
      yield* request.answer({ outcome: "cancelled" })
      sdk.output.enqueue(ok)
      yield* untilEnd(session)
      return modes
    })
    const always = ["default", "acceptEdits", "auto"]
    const toPlan = Effect.sync(() => sdk.reports("plan"))
    assert.deepStrictEqual(yield* offered(yield* openIn(driver, "plan")), always)
    assert.deepStrictEqual(yield* offered(yield* openIn(driver, "default"), toPlan), always)

    const full = yield* openIn(driver, "bypassPermissions")
    yield* full.setConfig({ mode: "plan" })
    assert.deepStrictEqual(yield* offered(full), [...always, "bypassPermissions"])
    // It was in another mode since.
    yield* full.setConfig({ mode: "default" })
    yield* full.setConfig({ mode: "plan" })
    assert.deepStrictEqual(yield* offered(full), always)
    // Also when Claude went to plan mode by itself.
    const itself = yield* openIn(driver, "bypassPermissions")
    assert.deepStrictEqual(yield* offered(itself, toPlan), [...always, "bypassPermissions"])
  }))

test("refuses a model that plans with another, and says so when the settings have it", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    for (const model of ["opusplan", "OpusPlan", " opusplan ", "opusplan[1m]", "OPUSPLAN [1M]"]) {
      const config = { mode: "default", model }
      assert.strictEqual(
        (yield* Effect.flip(driver.validateConfig(config))).configId,
        "model",
        model
      )
      assert.strictEqual(
        (yield* Effect.flip(session.setConfig(config)))._tag,
        "InvalidConfigOption"
      )
    }
    for (const model of ["opus", "opus[1m]", "claude-opus-5-5", "my-opusplan"])
      assert.strictEqual(yield* driver.validateConfig({ mode: "default", model }), undefined)

    const usual = [{ value: "default" }, { value: "opus" }]
    for (const [models, config, says] of [
      [[...usual, { value: "opusplan[1m]" }], { mode: "default" }, 1],
      [usual, { mode: "default" }, 0],
      [[...usual, { value: "opusplan" }], { mode: "default", model: "haiku" }, 0],
      // From a newer version.
      ["none", { mode: "default" }, 0]
    ] as const) {
      sdk.handshake = { models, current_permission_mode: "default" }
      const opened = yield* driver.open({ ...openOptions, config })
      yield* opened.startTurn(turn)
      sdk.output.enqueue(ok)
      const said = noticed(yield* untilEnd(opened))
      assert.strictEqual(said.filter((title) => title.includes("opusplan")).length, says)
    }
  }))

test("a plan that is kept, cancelled or interrupted leaves the session in plan mode", (sdk, driver) =>
  Effect.gen(function* () {
    for (const how of ["keep", "cancel", "interrupt", "close"] as const) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* driver.open(inPlan)
          yield* session.startTurn(turn)
          const { answer, request } = yield* submitPlan(sdk, session)
          if (how === "keep")
            yield* request.answer({ outcome: "selected", optionId: "reject_once" })
          if (how === "cancel") yield* request.answer({ outcome: "cancelled" })
          if (how === "interrupt") yield* session.interrupt
          if (how === "close") sdk.output.close()
          else sdk.output.enqueue(ok)
          const events = yield* how === "close"
            ? Effect.map(untilFailure(session), (failed) => failed.events)
            : untilEnd(session)
          partialDeepStrictEqual(yield* Fiber.join(answer), { behavior: "deny" })
          // Too late, or a second time.
          yield* request.answer({ outcome: "selected", optionId: "auto" })
          const ends = how === "interrupt" || how === "close"
          assert.deepStrictEqual(
            events.map((e) => e.type),
            [
              ...(ends ? ["permission_withdrawn"] : []),
              ...(how === "close" ? ["retired"] : []),
              "turn_ended"
            ],
            how
          )
          assert.deepStrictEqual(configs(events), [])
        })
      )
    }
  }))

// ── The owner's latest choice, once the CLI has confirmed it ────────────────

/** What the CLI says once it has taken the approval of a plan. */
const leavePlan = (sdk: TestSdk, mode: string) => {
  sdk.reports(mode)
  const content = [{ type: "tool_result", tool_use_id: "tool", content: "Approved." }]
  sdk.output.enqueue({ type: "user", message: { content } })
}

test("a mode that asks nobody does not count before the CLI has confirmed it", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of unasked)
      for (const how of ["refused", "another", "silent"]) {
        const full = { ...openOptions, config: { mode: "bypassPermissions" } }
        const session = yield* driver.open(full)
        yield* session.setConfig({ mode: "default" })
        yield* session.startTurn(turn)
        const answer = Promise.withResolvers<{ mode: "default" }>()
        sdk.setMode = async (to) => (to === mode ? answer.promise : { mode: to })
        sdk.calls = []
        const change = yield* Effect.forkChild(Effect.exit(session.setConfig({ mode })), {
          startImmediately: true
        })
        // Such as by a hook, or said ahead of the answer.
        sdk.reports(mode)
        yield* settle
        if (how === "refused") answer.reject(new Error(disabled(mode)))
        if (how === "another") answer.resolve({ mode: "default" })
        if (how === "silent") yield* TestClock.adjust("15 seconds")
        const exit = yield* Fiber.join(change)
        if (how === "another") assert.deepStrictEqual(exit, Exit.succeed({ mode: "default" }))
        else assert.strictEqual(exit._tag, "Failure")
        if (how !== "silent") sdk.output.enqueue(ok)
        const events = yield* how === "silent"
          ? Effect.map(untilFailure(session), (failed) => failed.events)
          : untilEnd(session)
        assert.ok(!configs(events).includes(mode), `${mode} ${how}`)
        // Nor is the CLI left in it: set back, or given up.
        if (how === "refused") assert.deepStrictEqual(sdk.calls, [mode, "default"])
        sdk.setMode = async (to) => ({ mode: to })
      }
  }))

test("a plan's mode that is dropped while the CLI is asked for it is undone", (sdk, driver) =>
  Effect.gen(function* () {
    for (const [how, kept] of [
      ["interrupt", "default"],
      ["another mode", "acceptEdits"],
      ["nothing", "auto"]
    ] as const) {
      const session = yield* driver.open(inPlan)
      yield* session.startTurn(turn)
      const { request } = yield* submitPlan(sdk, session)
      const answer = Promise.withResolvers<{ mode: "auto" }>()
      sdk.setMode = async (mode) => (mode === "auto" ? answer.promise : { mode })
      yield* request.answer({ outcome: "selected", optionId: "auto" })
      leavePlan(sdk, "default")
      yield* settle
      assert.strictEqual(sdk.calls.at(-1), "auto")
      if (how === "interrupt") yield* session.interrupt
      // It waits for the change that is on its way, and counts from now on.
      const change = yield* Effect.forkChild(
        how === "another mode" ? session.setConfig({ mode: kept }) : Effect.void,
        { startImmediately: true }
      )
      yield* settle
      answer.resolve({ mode: "auto" })
      yield* Fiber.join(change)
      yield* settle
      const left = sdk.calls.slice(sdk.calls.lastIndexOf("auto") + 1)
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      const last = configs(events).at(-1)
      assert.strictEqual(last, kept, how)
      if (how === "nothing") {
        assert.deepStrictEqual([left, noticed(events)], [[], []])
        continue
      }
      assert.ok(!configs(events).includes("auto"), how)
      assert.ok(left.includes("default"), how)
      assert.match(noticed(events).join(), /"Auto", which you did not choose/)
    }
  }))

test("of a plan's mode and a queued full access, the later choice stands", (sdk, driver) =>
  Effect.gen(function* () {
    const full = { mode: "bypassPermissions" }
    refusing(sdk, { bypassPermissions: notLaunched })
    // The plan last, also where the mode that runs is the one it names.
    for (const running of ["default", "plan"]) {
      const session = yield* openIn(driver, running)
      yield* session.startTurn(turn)
      const { request } = yield* submitPlan(sdk, session)
      yield* session.setConfig(full)
      yield* request.answer({ outcome: "selected", optionId: "default" })
      leavePlan(sdk, "default")
      sdk.output.enqueue(ok)
      assert.strictEqual(configs(yield* untilEnd(session)).at(-1), "default", running)
    }
    // Full access last.
    const session = yield* driver.open(inPlan)
    yield* session.startTurn(turn)
    const { request } = yield* submitPlan(sdk, session)
    yield* request.answer({ outcome: "selected", optionId: "acceptEdits" })
    const choosing = yield* Effect.forkChild(session.setConfig(full), { startImmediately: true })
    leavePlan(sdk, "default")
    assert.deepStrictEqual(yield* Fiber.join(choosing), full)
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(configs(yield* untilEnd(session)), ["default", full.mode])
  }))

/**
 * A CLI with a plan that is to be approved. It keeps the mode that it is in, and
 * takes the one that an approval carries only when a test says so.
 */
const planning = Effect.fnUntraced(function* (sdk: TestSdk, driver: AgentDriver) {
  const session = yield* driver.open(inPlan)
  yield* session.startTurn(turn)
  const { answer, request } = yield* submitPlan(sdk, session)
  const cli = { mode: "plan" }
  sdk.setMode = async (mode) => {
    cli.mode = mode
    return { mode }
  }
  sdk.calls = []
  return {
    session,
    cli,
    approve: Effect.fnUntraced(function* (optionId: string) {
      yield* request.answer({ outcome: "selected", optionId })
      yield* settle
    }),
    /** It takes the approval, and says so. Its result follows later. */
    report: Effect.gen(function* () {
      const given = yield* Fiber.join(answer)
      assert.ok(given?.behavior === "allow")
      const [update] = given.updatedPermissions ?? []
      assert.ok(update?.type === "setMode")
      cli.mode = update.mode
      sdk.reports(update.mode)
      yield* settle
    }),
    result: Effect.gen(function* () {
      const content = [{ type: "tool_result", tool_use_id: "tool", content: "Approved." }]
      sdk.output.enqueue({ type: "user", message: { content } })
      yield* settle
    })
  }
})

test("an explicit choice wins over a plan's, whenever it is made", (sdk, driver) =>
  Effect.gen(function* () {
    for (const option of ["default", "acceptEdits", "auto"])
      for (const explicit of ["acceptEdits", "plan", "default"])
        for (const when of ["before the report", "at the report", "after the result"]) {
          const which = `${explicit} ${when} of ${option}`
          const { session, cli, approve, report, result } = yield* planning(sdk, driver)
          const choose = Effect.forkChild(session.setConfig({ mode: explicit }), {
            startImmediately: true
          })
          yield* approve(option)
          const before = when === "before the report" ? yield* choose : undefined
          yield* settle
          yield* report
          const at = when === "at the report" ? yield* choose : undefined
          yield* settle
          yield* result
          const choosing = before ?? at ?? (yield* choose)
          assert.deepStrictEqual(yield* Fiber.join(choosing), { mode: explicit }, which)
          yield* settle
          sdk.output.enqueue(ok)
          const events = yield* untilEnd(session)
          // What the CLI is in, what is shown, and what was chosen last.
          assert.deepStrictEqual([cli.mode, configs(events).at(-1)], [explicit, explicit], which)
        }
  }))

test("no change of the mode crosses an approval", (sdk, driver) =>
  Effect.gen(function* () {
    const { session, approve, report, result } = yield* planning(sdk, driver)
    yield* approve("acceptEdits")
    const choosing = yield* Effect.forkChild(session.setConfig({ mode: "dontAsk" }), {
      startImmediately: true
    })
    yield* settle
    yield* report
    assert.deepStrictEqual(sdk.calls, [])
    yield* result
    yield* Fiber.join(choosing)
    // Nor is the plan's mode asked for any more, but the one that asks.
    assert.deepStrictEqual(sdk.calls, ["default", "dontAsk"])
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(configs(yield* untilEnd(session)), ["default", "dontAsk"])
  }))

// ── Nothing is left for a late message to act on ────────────────────────────

/**
 * Everything that a session reports from now on, and why its stream failed. Not
 * `untilEnd`: that loses what comes in one piece with the end of the turn.
 */
const watch = Effect.fnUntraced(function* (session: DriverSession) {
  const seen: DriverEvent[] = []
  yield* Effect.forkChild(
    Effect.exit(Stream.runForEach(session.events, (e) => Effect.sync(() => seen.push(e)))),
    { startImmediately: true }
  )
  return seen
})

/** Has the CLI leave a change unanswered until the test answers it. */
const unanswered = (sdk: TestSdk, cli: { mode: string }, ...modes: ReadonlyArray<string>) => {
  const answer = Promise.withResolvers<void>()
  sdk.setMode = async (to) => {
    if (modes.includes(to)) await answer.promise
    cli.mode = to
    return { mode: to }
  }
  return answer
}

test("an answer that follows the report that the prompt is over enables nothing", (sdk, driver) =>
  Effect.gen(function* () {
    for (const state of ["cancelled", "discarded", "completed"])
      for (const mode of ["auto", "acceptEdits"] as const) {
        const { session, cli, approve, report, result } = yield* planning(sdk, driver)
        const answer = unanswered(sdk, cli, mode)
        const seen = yield* watch(session)
        yield* approve(mode)
        yield* report
        yield* result
        sdk.lifecycle(state)
        yield* settle
        yield* TestClock.adjust("100 millis")
        answer.resolve()
        yield* settle
        yield* TestClock.adjust("2 seconds")
        yield* settle
        assert.ok(types(seen).includes("turn_ended"))
        assert.strictEqual(configs(seen).at(-1), "default", `${state} ${mode}`)
        assert.ok(mode !== "auto" || !configs(seen).includes(mode))
      }
  }))

test("a replaced choice that the CLI confirms after an aborted turn is not left on", (sdk, driver) =>
  Effect.gen(function* () {
    const { session, approve, report, result } = yield* planning(sdk, driver)
    const answer = Promise.withResolvers<{ mode: "acceptEdits" }>()
    sdk.setMode = async (to) => {
      if (to === "acceptEdits") return answer.promise
      if (to === "plan") throw new Error("refused")
      return { mode: to }
    }
    const seen = yield* watch(session)
    yield* approve("acceptEdits")
    yield* report
    yield* result
    const choosing = yield* Effect.forkChild(Effect.exit(session.setConfig({ mode: "plan" })), {
      startImmediately: true
    })
    yield* settle
    sdk.output.enqueue({ ...ok, terminal_reason: "aborted_streaming" })
    yield* settle
    answer.resolve({ mode: "acceptEdits" })
    yield* Fiber.join(choosing)
    yield* settle
    assert.ok(types(seen).includes("turn_ended"))
    assert.notStrictEqual(configs(seen).at(-1), "acceptEdits")
  }))

test("a choice that could not wait for an approval does not come back", (sdk, driver) =>
  Effect.gen(function* () {
    for (const order of ["result first", "report first", "report and a failed result"]) {
      const { session, cli, approve, report, result } = yield* planning(sdk, driver)
      const seen = yield* watch(session)
      yield* approve("auto")
      const choosing = yield* Effect.forkChild(Effect.exit(session.setConfig({ mode: "plan" })), {
        startImmediately: true
      })
      yield* settle
      yield* TestClock.adjust("5 seconds")
      const exit = yield* Fiber.join(choosing)
      // Told to wait, rather than told that it has worked.
      assert.strictEqual(exit._tag, "Failure", order)
      assert.match(JSON.stringify(exit), /still acting on the approved plan/)
      if (order === "result first") yield* result
      yield* report
      if (order === "report first") yield* result
      if (order === "report and a failed result") {
        const content = [{ type: "tool_result", tool_use_id: "tool", is_error: true, content: "" }]
        sdk.output.enqueue({ type: "user", message: { content } })
        yield* settle
        assert.deepStrictEqual([cli.mode, sdk.calls], ["default", []])
      }
      sdk.output.enqueue(ok)
      yield* settle
      const last = configs(seen).at(-1)
      if (order === "report first") assert.deepStrictEqual([cli.mode, last], ["auto", "auto"])
      else assert.strictEqual(last, "default", order)
    }
  }))

test("a choice made while an approval is on its way counts once, and as confirmed", (sdk, driver) =>
  Effect.gen(function* () {
    const { session, cli, approve, report, result } = yield* planning(sdk, driver)
    yield* approve("default")
    const choosing = yield* Effect.forkChild(Effect.exit(session.setConfig({ mode: "auto" })), {
      startImmediately: true
    })
    yield* settle
    yield* TestClock.adjust("5 seconds")
    yield* Fiber.join(choosing)
    sdk.setMode = async (to) => {
      cli.mode = to === "auto" ? "dontAsk" : to
      return { mode: to === "auto" ? "dontAsk" : to }
    }
    yield* report
    yield* result
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(configs(yield* untilEnd(session)), ["default"])
    assert.deepStrictEqual([cli.mode, sdk.calls], ["default", ["default"]])
  }))

test("a switch that nobody chose is judged once the approval is through", (sdk, driver) =>
  Effect.gen(function* () {
    for (const failed of [false, true]) {
      const { session, cli, approve, report } = yield* planning(sdk, driver)
      yield* approve("default")
      yield* report
      cli.mode = "auto"
      sdk.reports("auto")
      yield* settle
      assert.deepStrictEqual(sdk.calls, [])
      const content = [{ type: "tool_result", tool_use_id: "tool", is_error: failed, content: "" }]
      sdk.output.enqueue({ type: "user", message: { content } })
      yield* settle
      // Set back, and then asked for as after any approval.
      const calls = failed ? ["default"] : ["default", "default"]
      assert.deepStrictEqual([cli.mode, sdk.calls], ["default", calls])
      sdk.output.enqueue(ok)
      const events = yield* untilEnd(session)
      assert.deepStrictEqual([configs(events), noticed(events).length], [["default"], 1])
    }
  }))

/** Each way in which a turn can end, and what the CLI then says. */
const endings: Record<string, (sdk: TestSdk, session: DriverSession) => Effect.Effect<unknown>> = {
  "by its result": (sdk) => Effect.sync(() => sdk.output.enqueue(ok)),
  aborted: (sdk) =>
    Effect.sync(() => sdk.output.enqueue({ ...ok, terminal_reason: "aborted_tools" })),
  "with an error": (sdk) =>
    Effect.sync(() =>
      sdk.output.enqueue({ ...ok, subtype: "error_during_execution", is_error: true })
    ),
  "reported as cancelled": (sdk) => Effect.sync(() => sdk.lifecycle("cancelled")),
  "reported as discarded": (sdk) => Effect.sync(() => sdk.lifecycle("discarded")),
  "by an interrupt": (sdk, session) =>
    Effect.andThen(
      Effect.ignore(session.interrupt),
      Effect.sync(() => sdk.output.enqueue(ok))
    ),
  "by a crash": (sdk) => Effect.sync(() => sdk.output.close())
}
/** Ends the turn, and returns what is reported up to its end. */
const endBy = Effect.fnUntraced(function* (
  how: string,
  sdk: TestSdk,
  session: DriverSession,
  seen: ReadonlyArray<DriverEvent>
) {
  yield* endings[how]?.(sdk, session) ?? Effect.void
  yield* settle
  yield* TestClock.adjust("2 seconds")
  yield* settle
  const end = types(seen).lastIndexOf("turn_ended")
  assert.ok(end >= 0, how)
  return seen.slice(0, end + 1)
})
const types = (events: ReadonlyArray<DriverEvent>) => events.map((e) => e.type)

test("a turn that ends with an approval on its way retires the process", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["default", "acceptEdits", "auto"])
      for (const how of Object.keys(endings))
        for (const reported of [false, true]) {
          const which = JSON.stringify({ mode, how, reported })
          const { session, cli, approve, report, result } = yield* planning(sdk, driver)
          const seen = yield* watch(session)
          yield* approve(mode)
          if (reported) yield* report
          const events = yield* endBy(how, sdk, session, seen)
          assert.deepStrictEqual(types(events).slice(-2), ["retired", "turn_ended"], which)
          assert.strictEqual(configs(events).at(-1) ?? "plan", reported ? "default" : "plan", which)
          if (how !== "by a crash") {
            if (!reported) yield* report
            yield* result
            sdk.reports("auto")
          }
          assert.deepStrictEqual(
            sdk.calls.filter((call) => call !== "interrupt"),
            [],
            which
          )
          assert.strictEqual(cli.mode, reported || how !== "by a crash" ? "default" : "plan")
          yield* settle
          yield* TestClock.adjust("1 minute")
          assert.deepStrictEqual(seen.slice(events.length), [], which)
          yield* Effect.flip(session.startTurn(turn))
        }
  }))

test("a turn that ends with a change of the mode on its way retires the process", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["acceptEdits", "auto"] as const)
      for (const how of Object.keys(endings))
        for (const by of ["plan", "config"]) {
          const which = JSON.stringify({ mode, how, by })
          const { session, cli, approve, report, result } = yield* planning(sdk, driver)
          const answer = unanswered(sdk, cli, mode)
          const seen = yield* watch(session)
          yield* approve(by === "plan" ? mode : "default")
          yield* report
          yield* result
          const choosing =
            by === "plan"
              ? undefined
              : yield* Effect.forkChild(Effect.exit(session.setConfig({ mode })), {
                  startImmediately: true
                })
          yield* settle
          const events = yield* endBy(how, sdk, session, seen)
          assert.deepStrictEqual(types(events).slice(-2), ["retired", "turn_ended"], which)
          assert.strictEqual(configs(events).at(-1), "default", which)
          const said = `Claude Code did not confirm the mode "${named[mode]}"`
          assert.strictEqual(noticed(events).includes(said), by === "plan", which)
          const after: DriverEvent[] = []
          if (choosing && how !== "by a crash") {
            // The user chose it for the session, so the next process has it.
            assert.deepStrictEqual(yield* Fiber.join(choosing), Exit.succeed({ mode }), which)
            after.push({ type: "config_changed", config: { mode } })
          }
          const calls = [...sdk.calls]
          answer.resolve()
          yield* settle
          assert.deepStrictEqual(sdk.calls, calls, which)
          if (how !== "by a crash") sdk.reports("bypassPermissions")
          yield* settle
          yield* TestClock.adjust("1 minute")
          assert.deepStrictEqual(seen.slice(events.length), after, which)
          yield* Effect.flip(session.startTurn(turn))
        }
  }))

test("a turn that ends together with an approval's result retires the process", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["default", "acceptEdits", "auto"])
      for (const end of [ok, { ...ok, terminal_reason: "aborted_tools" }]) {
        const { session, approve, report } = yield* planning(sdk, driver)
        const seen = yield* watch(session)
        yield* approve(mode)
        yield* report
        // Nothing is asked of the CLI in between, so nothing is under way yet.
        const content = [{ type: "tool_result", tool_use_id: "tool", content: "Approved." }]
        sdk.output.enqueue({ type: "user", message: { content } })
        sdk.output.enqueue(end)
        yield* settle
        assert.deepStrictEqual(types(seen).slice(-2), ["retired", "turn_ended"], mode)
        assert.strictEqual(configs(seen).at(-1), "default", mode)
        // The next process is in the mode that asks, as the user is told when
        // they had chosen another.
        assert.strictEqual(noticed(seen).length, mode === "default" ? 0 : 1, mode)
        assert.deepStrictEqual(sdk.calls, [], mode)
      }
  }))

test("a process that is given up takes no other turn, whatever it is given up for", (sdk, driver) =>
  Effect.gen(function* () {
    for (const how of ["no mode after a plan", "an interrupt without an answer"]) {
      const { session, approve, result } = yield* planning(sdk, driver)
      const seen = yield* watch(session)
      if (how === "no mode after a plan") {
        refusing(sdk, { auto: "refused", default: "refused" })
        yield* approve("auto")
        yield* result
      } else {
        sdk.interrupt = never
        yield* Effect.forkChild(Effect.exit(session.interrupt), { startImmediately: true })
        yield* TestClock.adjust("1 minute")
      }
      yield* settle
      // The manager hands out the next prompt at the end of the turn. That can
      // be before it hears that the process is gone.
      assert.deepStrictEqual(types(seen).slice(-2), ["retired", "turn_ended"], how)
      yield* Effect.flip(session.startTurn(turn))
    }
  }))

test("a process with nothing unsettled goes on after its turn", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["default", "acceptEdits", "auto"])
      for (const how of Object.keys(endings)) {
        if (how === "by a crash") continue
        const { session, cli, approve, report, result } = yield* planning(sdk, driver)
        const seen = yield* watch(session)
        yield* approve(mode)
        yield* report
        yield* result
        yield* endBy(how, sdk, session, seen)
        assert.deepStrictEqual([cli.mode, configs(seen).at(-1)], [mode, mode])
        // So is a change that was refused, or undone.
        const other = mode === "auto" ? "acceptEdits" : "auto"
        refusing(sdk, { [other]: "refused" })
        yield* session.startTurn(turn)
        assert.strictEqual((yield* Effect.exit(session.setConfig({ mode: other })))._tag, "Failure")
        sdk.reports("bypassPermissions")
        sdk.output.enqueue(ok)
        yield* settle
        yield* session.startTurn(turn)
        assert.strictEqual(types(seen).filter((type) => type === "turn_ended").length, 2)
        assert.ok(!types(seen).includes("retired"), `${mode} ${how}`)
      }
  }))

/** It takes the approval, and its result is there before it says so. */
const resultFirst = Effect.fnUntraced(function* (
  sdk: TestSdk,
  { cli, result }: Effect.Success<ReturnType<typeof planning>>
) {
  cli.mode = "default"
  const answer = sdk.setMode
  sdk.setMode = async (mode) => {
    sdk.setMode = answer
    sdk.reports("default")
    return answer(mode)
  }
  yield* result
})

test("every approval is followed by one request for the mode that was chosen", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["default", "acceptEdits", "auto"])
      for (const order of ["report first", "result first"]) {
        const which = `${mode}, ${order}`
        const plan = yield* planning(sdk, driver)
        const seen = yield* watch(plan.session)
        yield* plan.approve(mode)
        if (order === "report first") yield* Effect.andThen(plan.report, plan.result)
        else yield* resultFirst(sdk, plan)
        yield* settle
        assert.deepStrictEqual([sdk.calls, plan.cli.mode], [[mode], mode], which)
        assert.strictEqual(configs(seen).at(-1), mode, which)
        assert.deepStrictEqual(noticed(seen), [], which)
        // Once that is through, only a change is asked for, as ever.
        yield* plan.session.setConfig({ mode })
        assert.deepStrictEqual(sdk.calls, [mode], which)
      }
  }))

test("what is chosen during an approval is asked for, whatever is shown by then", (sdk, driver) =>
  Effect.gen(function* () {
    for (const option of ["default", "acceptEdits", "auto"])
      for (const explicit of ["plan", "default", "acceptEdits"])
        for (const order of ["report first", "result first"]) {
          const which = `${explicit} after ${option}, ${order}`
          const plan = yield* planning(sdk, driver)
          const seen = yield* watch(plan.session)
          yield* plan.approve(option)
          const choosing = yield* Effect.forkChild(plan.session.setConfig({ mode: explicit }), {
            startImmediately: true
          })
          if (order === "report first") yield* Effect.andThen(plan.report, plan.result)
          else yield* resultFirst(sdk, plan)
          assert.deepStrictEqual(yield* Fiber.join(choosing), { mode: explicit }, which)
          yield* settle
          assert.deepStrictEqual(sdk.calls, ["default", explicit], which)
          assert.deepStrictEqual([plan.cli.mode, configs(seen).at(-1)], [explicit, explicit], which)
        }
  }))

test("a plan's mode that is refused before the CLI says it left the plan", (sdk, driver) =>
  Effect.gen(function* () {
    const plan = yield* planning(sdk, driver)
    const seen = yield* watch(plan.session)
    refusing(sdk, { auto: disabled("auto") })
    yield* plan.approve("auto")
    yield* plan.result
    yield* settle
    assert.deepStrictEqual(sdk.calls, ["auto", "default"])
    assert.deepStrictEqual(configs(seen), ["default"])
    // Claude has not switched to plan mode by itself.
    assert.deepStrictEqual(noticeTexts(seen), [
      {
        title: 'The mode "Auto" is not available here',
        description:
          'Claude asks before each edit and command instead. Claude Code does not allow the mode "Auto" here. Its settings, your organization, your plan or the model rule it out.'
      }
    ])
  }))

test("a refusal of default changes nothing when the CLI has said that it is there", (sdk, driver) =>
  Effect.gen(function* () {
    const plan = yield* planning(sdk, driver)
    const seen = yield* watch(plan.session)
    refusing(sdk, { default: "refused" })
    yield* plan.approve("default")
    yield* Effect.andThen(plan.report, plan.result)
    yield* settle
    assert.deepStrictEqual(
      [sdk.calls, configs(seen), noticed(seen)],
      [["default"], ["default"], []]
    )
  }))

test("a process that does not confirm the mode after an approval is given up", (sdk, driver) =>
  Effect.gen(function* () {
    for (const how of ["refused", "silent"]) {
      const plan = yield* planning(sdk, driver)
      if (how === "refused") refusing(sdk, { default: "refused" })
      else sdk.setMode = never
      yield* plan.approve("default")
      yield* plan.result
      yield* TestClock.adjust("15 seconds")
      const { events } = yield* untilFailure(plan.session)
      assert.deepStrictEqual(
        [configs(events), noticeTexts(events)],
        [
          ["default"],
          [
            {
              title: 'Claude Code did not confirm the mode "Ask"',
              description:
                'The session goes on in "Ask", where Claude asks before each edit and command. Its next turn runs in a new process.'
            }
          ]
        ],
        how
      )
      partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
    }
  }))

test("the mode of a plan whose turn was cancelled is default, also when nobody says so", (sdk, driver) =>
  Effect.gen(function* () {
    const plan = yield* planning(sdk, driver)
    const seen = yield* watch(plan.session)
    yield* plan.approve("auto")
    yield* plan.session.interrupt
    yield* resultFirst(sdk, plan)
    yield* settle
    assert.deepStrictEqual(sdk.calls, ["interrupt", "default"])
    sdk.output.enqueue(ok)
    yield* settle
    assert.deepStrictEqual([plan.cli.mode, configs(seen)], ["default", ["default"]])
    assert.ok(!types(seen).includes("retired"))
  }))

test("a change that is confirmed right before the end of the turn is settled", (sdk, driver) =>
  Effect.gen(function* () {
    for (const by of ["plan", "config"]) {
      const { session, cli, approve, report, result } = yield* planning(sdk, driver)
      const seen = yield* watch(session)
      yield* approve(by === "plan" ? "auto" : "default")
      yield* report
      if (by === "config") yield* result
      sdk.afterMode = () => sdk.output.enqueue(ok)
      if (by === "plan") yield* result
      if (by === "config")
        assert.deepStrictEqual(yield* session.setConfig({ mode: "auto" }), { mode: "auto" })
      yield* settle
      assert.deepStrictEqual([cli.mode, configs(seen)], ["auto", ["default", "auto"]], by)
      assert.deepStrictEqual(types(seen).slice(-1), ["turn_ended"])
      assert.ok(!types(seen).includes("retired"), by)
      sdk.afterMode = () => {}
    }
  }))

test("a config on a process that is done is only for the next one", (sdk, driver) =>
  Effect.gen(function* () {
    const { session, approve } = yield* planning(sdk, driver)
    const seen = yield* watch(session)
    yield* approve("auto")
    const waiting = yield* Effect.forkChild(session.setConfig({ mode: "acceptEdits" }), {
      startImmediately: true
    })
    yield* settle
    yield* endBy("aborted", sdk, session, seen)
    // It had waited for the approval, and is not lost with it.
    assert.deepStrictEqual(yield* Fiber.join(waiting), { mode: "acceptEdits" })
    const full = { mode: "bypassPermissions", model: "opus" }
    assert.deepStrictEqual(yield* session.setConfig(full), full)
    assert.deepStrictEqual(sdk.calls, [])
    yield* settle
    assert.deepStrictEqual(configs(seen), ["acceptEdits", "bypassPermissions"])
  }))

test("an approval holds the mode for as long as it takes, and an interrupt does not wait", (sdk, driver) =>
  Effect.gen(function* () {
    const { session, cli, approve, report, result } = yield* planning(sdk, driver)
    yield* approve("auto")
    yield* report
    // Such as by a hook of the engineer's.
    yield* TestClock.adjust("5 minutes")
    assert.deepStrictEqual([sdk.calls, cli.mode], [[], "default"])
    yield* result
    assert.strictEqual(cli.mode, "auto")
    sdk.output.enqueue(ok)
    yield* untilEnd(session)

    const other = yield* planning(sdk, driver)
    yield* other.approve("auto")
    yield* other.session.interrupt
    assert.deepStrictEqual(sdk.calls, ["interrupt"])
  }))

test("says so too when the CLI's answer cannot be relied on", (sdk, driver) =>
  Effect.gen(function* () {
    const said = sdk.said
    for (const how of ["not in its output", "not set back"]) {
      const { session, approve, report, result } = yield* planning(sdk, driver)
      if (how === "not in its output") sdk.said = () => {}
      else
        sdk.setMode = async () => {
          sdk.reports("bypassPermissions")
          throw new Error(disabled("auto"))
        }
      yield* approve("auto")
      yield* report
      yield* result
      const { events } = yield* untilFailure(session)
      assert.deepStrictEqual(
        [configs(events), noticed(events)],
        [["default"], ['Claude Code did not confirm the mode "Auto"']],
        how
      )
      sdk.said = said
    }
  }))

test("a choice is not taken for an earlier one of the same mode", (sdk, driver) =>
  Effect.gen(function* () {
    const { session, approve, report, result } = yield* planning(sdk, driver)
    const answer = Promise.withResolvers<{ mode: "auto" }>()
    let asked = 0
    sdk.setMode = async (mode) => {
      if (mode !== "auto") return { mode }
      if (++asked === 1) return answer.promise
      throw new Error(disabled("auto"))
    }
    yield* approve("auto")
    yield* report
    yield* result
    // Dropped, and chosen again. That one is refused.
    yield* session.interrupt
    const again = yield* Effect.forkChild(Effect.exit(session.setConfig({ mode: "auto" })), {
      startImmediately: true
    })
    yield* settle
    answer.resolve({ mode: "auto" })
    assert.strictEqual((yield* Fiber.join(again))._tag, "Failure")
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(configs(yield* untilEnd(session)), ["default"])
  }))

test("of two choices of the same mode, the one between them parts them", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const answer = Promise.withResolvers<{ mode: "auto" }>()
    let asked = 0
    sdk.setMode = async (mode) => {
      if (mode !== "auto") return { mode }
      if (++asked === 1) return answer.promise
      throw new Error(disabled("auto"))
    }
    const choosing = yield* Effect.forEach(["auto", "plan", "auto"], (mode) =>
      Effect.forkChild(Effect.exit(session.setConfig({ mode })), { startImmediately: true })
    )
    yield* settle
    answer.resolve({ mode: "auto" })
    const exits = yield* Effect.forEach(choosing, (fiber) => Fiber.join(fiber))
    assert.strictEqual(exits.at(-1)?._tag, "Failure")
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(configs(yield* untilEnd(session)), ["plan"])
  }))

test("when a plan's mode is not to be had, the session really is in default", (sdk, driver) =>
  Effect.gen(function* () {
    for (const how of ["refused", "another"])
      for (const mode of ["auto", "acceptEdits"] as const) {
        const { session, cli, approve, report, result } = yield* planning(sdk, driver)
        sdk.setMode = async (to) => {
          cli.mode = to === mode ? "dontAsk" : to
          // The CLI goes somewhere else, whatever it answers.
          if (to === mode && how === "refused") {
            sdk.reports("dontAsk")
            throw new Error(disabled(mode))
          }
          return { mode: to === mode ? "dontAsk" : to }
        }
        yield* approve(mode)
        yield* report
        yield* result
        yield* settle
        sdk.output.enqueue(ok)
        const events = yield* untilEnd(session)
        assert.deepStrictEqual([cli.mode, configs(events).at(-1)], ["default", "default"])
        const said = noticed(events).join("\n")
        assert.match(said, /not available here/)
        assert.match(said, /"Don't ask", which you did not choose\. It is back in "Ask"/)
      }
    // It does not go back, so it is given up.
    const { session, approve, report, result } = yield* planning(sdk, driver)
    sdk.setMode = async () => ({ mode: "dontAsk" })
    yield* approve("auto")
    yield* report
    yield* result
    const { events } = yield* untilFailure(session)
    assert.strictEqual(configs(events).at(-1), "default")
    partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
  }))

test("says that a plan's mode was not confirmed before it gives the process up", (sdk, driver) =>
  Effect.gen(function* () {
    for (const mode of ["auto", "acceptEdits"] as const) {
      const { session, approve, report, result } = yield* planning(sdk, driver)
      sdk.setMode = never
      yield* approve(mode)
      yield* report
      yield* result
      yield* TestClock.adjust("15 seconds")
      const { events } = yield* untilFailure(session)
      assert.deepStrictEqual(
        [configs(events), noticed(events)],
        [["default"], [`Claude Code did not confirm the mode "${named[mode]}"`]]
      )
      assert.deepStrictEqual(types(events).slice(-3), ["update", "retired", "turn_ended"])
    }
  }))

test("only a process that lacks the flag hands full access to the next one", (sdk, driver) =>
  Effect.gen(function* () {
    for (const refusal of [
      "Bypass permissions is on hold in this session and can't be turned on from here.",
      disabled("bypassPermissions"),
      "reworded",
      ""
    ]) {
      refusing(sdk, { bypassPermissions: refusal })
      const session = yield* driver.open(openOptions)
      const error = yield* Effect.flip(session.setConfig({ mode: "bypassPermissions" }))
      assert.ok(error._tag === "AgentError")
      assert.match(error.message, /does not allow full access here/)
      yield* session.startTurn(turn)
      sdk.output.enqueue(ok)
      assert.deepStrictEqual(yield* untilEnd(session), [
        { type: "turn_ended", stopReason: "end_turn" }
      ])
    }
  }))

test("turns off goals, subagents, background and scheduled work", (sdk, driver) =>
  Effect.gen(function* () {
    yield* driver.open(openOptions)
    assert.deepStrictEqual(sdk.options.disallowedTools, [
      "SetGoal",
      "Agent",
      "Task",
      "ListAgents",
      "SendMessage",
      "SubagentHandback",
      "CronCreate",
      "CronDelete",
      "CronList",
      "Monitor",
      "RemoteTrigger",
      "ScheduleWakeup",
      "Workflow"
    ])
    assert.strictEqual(sdk.options.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1")
    assert.strictEqual(sdk.options.askWhenAutoModeCannotCheck, true)
  }))

test("gives Claude Kunkodo's MCP server and allows its reads, in this process alone", (sdk, driver) =>
  Effect.gen(function* () {
    yield* driver.open(openOptions)
    assert.deepStrictEqual(sdk.options.mcpServers, {
      kunkodo: {
        type: "http",
        url: kunkodo.url,
        headers: { "x-kunkodo-agent-token": "session-token" },
        alwaysLoad: true,
        timeout: 60_000
      }
    })
    assert.deepStrictEqual(sdk.options.allowedTools, [
      "mcp__kunkodo__list_workstreams",
      "mcp__kunkodo__get_workstream",
      "mcp__kunkodo__get_session_workstream",
      "mcp__kunkodo__list_subscriptions",
      "mcp__kunkodo__get_workflow",
      "mcp__kunkodo__list_workflows"
    ])
    // The engineer's own servers load as before: nothing is made strict, and
    // no settings file is named.
    assert.strictEqual(sdk.options.strictMcpConfig, undefined)
    assert.strictEqual(sdk.options.settings, undefined)
    assert.deepStrictEqual(sdk.options.settingSources, ["user", "project", "local"])
  }))

// The system prompt Claude Code is given: its own, with Kunkodo's one guidance
// text appended, which is the only way Claude gets it (decision-review 0029).
const guided = { type: "preset", preset: "claude_code", append: kunkodoInstructions } as const

test("gives every Claude session Kunkodo's guidance in its system prompt", (sdk, driver) =>
  Effect.gen(function* () {
    // The recording policy and the rule for events, in one text.
    assert.include(kunkodoInstructions, eventTrustRule)
    assert.include(kunkodoInstructions, "write_decision")
    yield* Effect.scoped(driver.open(openOptions))
    assert.deepStrictEqual(sdk.options.systemPrompt, guided)
    // A resumed one is given it again: the system prompt is not kept in the
    // conversation.
    yield* Effect.scoped(driver.open(resume))
    assert.strictEqual(sdk.options.resume, "secret-id")
    assert.deepStrictEqual(sdk.options.systemPrompt, guided)
    // A checker loads no settings, which leaves the system prompt: it is an
    // option of the SDK's, not a setting.
    yield* Effect.scoped(driver.open({ ...openOptions, checker: true }))
    assert.deepStrictEqual(sdk.options.settingSources, [])
    assert.deepStrictEqual(sdk.options.systemPrompt, guided)
  }))

test("runs a checker with the tools that read and Kunkodo's alone, and asks nobody", (sdk, driver) =>
  Effect.gen(function* () {
    // Whatever mode its session names, a checker does not ask.
    const session = yield* driver.open({ ...openOptions, checker: true })
    assert.strictEqual(driver.checkerMode, "dontAsk")
    assert.strictEqual(sdk.options.permissionMode, "dontAsk")
    assert.deepStrictEqual(sdk.options.tools, ["Read", "Grep", "Glob"])
    assert.strictEqual(sdk.options.strictMcpConfig, true)
    // No settings of the engineer's, and every hook off from the CLI's own
    // arguments on.
    assert.deepStrictEqual(sdk.options.settingSources, [])
    assert.deepStrictEqual(sdk.options.settings, { disableAllHooks: true })
    assert.strictEqual(sdk.options.settingsDelivery, "argv")
    assert.deepStrictEqual(sdk.options.allowedTools, [
      "mcp__kunkodo__list_workstreams",
      "mcp__kunkodo__get_workstream",
      "mcp__kunkodo__get_session_workstream",
      "mcp__kunkodo__write_check",
      "Read",
      "Grep",
      "Glob"
    ])
    yield* session.startTurn(turn)
    // Should Claude Code ask, nobody is: the request is refused at once.
    const answer = yield* Effect.tryPromise({ try: () => sdk.ask(), catch: sdkFailure })
    assert.strictEqual(answer?.behavior, "deny")
    const write = yield* Effect.tryPromise({
      try: () => sdk.ask({}, "Write", { file_path: "/repo/a", content: "" }),
      catch: sdkFailure
    })
    assert.strictEqual(write?.behavior, "deny")
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  }))

for (const [said, shown] of [
  [{ name: "kunkodo", status: "failed", error: "secret detail" }, /could not connect.*it failed/],
  [{ name: "kunkodo", status: "needs-auth" }, /asked for a login/],
  [undefined, /did not load/]
] as const)
  test(`shows the engineer that Kunkodo's MCP server is ${said?.status ?? "missing"}, once`, (sdk, driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open(openOptions)
      yield* session.startTurn(turn)
      const init = {
        type: "system",
        subtype: "init",
        permissionMode: "default",
        mcp_servers: [{ name: "theirs", status: "connected" }, ...(said ? [said] : [])],
        user_message_uuid: messageId
      }
      sdk.output.enqueue(init)
      sdk.output.enqueue(init)
      sdk.output.enqueue(ok)
      const notices = (yield* untilEnd(session)).flatMap((event) =>
        event.type === "update" && event.update.sessionUpdate === "notice" ? [event.update] : []
      )
      assert.strictEqual(notices.length, 1)
      assert.strictEqual(notices[0]?.title, "Kunkodo's tools are not available to Claude")
      assert.match(notices[0]?.description ?? "", shown)
      assert.notMatch(notices[0]?.description ?? "", /secret/)
    }))

test("asks the engineer about a Kunkodo write in Kunkodo's own words", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const answer = yield* asked(
      sdk,
      { title: "Claude wants to use write_note" },
      "mcp__kunkodo__write_note",
      { workstreamId: "w", text: "Found the bug" }
    )
    const found = yield* Stream.runHead(
      Stream.filter(session.events, (e) => e.type === "permission_requested")
    )
    if (found._tag !== "Some" || found.value.type !== "permission_requested")
      return assert.fail("not asked")
    assert.strictEqual(found.value.title, "Write a note in this session's workstream?")
    assert.match(found.value.description ?? "", /The agent wrote: Found the bug/)
    yield* found.value.answer({ outcome: "selected", optionId: "allow_once" })
    partialDeepStrictEqual(yield* Fiber.join(answer), { behavior: "allow" })
  }))

for (const [later, shown] of [
  ["failed", /could not connect.*it failed/],
  ["pending", /did not connect .* in time/]
] as const)
  test(`asks again about a pending Kunkodo MCP server, and shows it ${later}`, (sdk, driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open(openOptions)
      yield* session.startTurn(turn)
      sdk.mcpStatuses = [
        [{ name: "kunkodo", status: "pending" }],
        ...Array.from({ length: 10 }, () => [{ name: "kunkodo", status: later }])
      ]
      sdk.output.enqueue({
        type: "system",
        subtype: "init",
        permissionMode: "default",
        mcp_servers: [{ name: "kunkodo", status: "pending" }],
        user_message_uuid: messageId
      })
      for (let i = 0; i < 6; i++) {
        yield* settle
        yield* TestClock.adjust("2 seconds")
      }
      yield* settle
      sdk.output.enqueue(ok)
      const notices = (yield* untilEnd(session)).flatMap((event) =>
        event.type === "update" && event.update.sessionUpdate === "notice" ? [event.update] : []
      )
      assert.strictEqual(notices.length, 1)
      assert.match(notices[0]?.description ?? "", shown)
      // Bounded: a few questions, and none after the answer or the window.
      const asked = sdk.calls.filter((call) => call === "mcpServerStatus").length
      assert.strictEqual(asked, later === "failed" ? 2 : 5)
    }))

test("asks no more once a pending Kunkodo MCP server has connected", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.mcpStatuses = [[{ name: "kunkodo", status: "connected" }]]
    sdk.output.enqueue({
      type: "system",
      subtype: "init",
      permissionMode: "default",
      mcp_servers: [{ name: "kunkodo", status: "pending" }],
      user_message_uuid: messageId
    })
    for (let i = 0; i < 6; i++) {
      yield* settle
      yield* TestClock.adjust("2 seconds")
    }
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.ok(
      !events.some((event) => event.type === "update" && event.update.sessionUpdate === "notice")
    )
    assert.strictEqual(sdk.calls.filter((call) => call === "mcpServerStatus").length, 1)
  }))

test("says nothing of Kunkodo's MCP server when it connected", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.output.enqueue({
      type: "system",
      subtype: "init",
      permissionMode: "default",
      mcp_servers: [{ name: "kunkodo", status: "connected" }],
      user_message_uuid: messageId
    })
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.ok(
      !events.some((event) => event.type === "update" && event.update.sessionUpdate === "notice")
    )
  }))

test("a call that the classifier refused does not read as running", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "auto" } })
    yield* session.startTurn(turn)
    const use = { type: "tool_use", id: "call", name: "Bash", input: { command: "rm a" } }
    sdk.output.enqueue({ type: "assistant", message: { id: "reply", content: [use] } })
    sdk.output.enqueue({
      type: "system",
      subtype: "permission_denied",
      tool_use_id: "call",
      decision_reason_type: "classifier",
      decision_reason: "Deletes a."
    })
    sdk.output.enqueue(ok)
    partialDeepStrictEqual(yield* untilEnd(session), [
      { update: { toolCallId: ownId("call"), status: "in_progress" } },
      {
        update: {
          toolCallId: ownId("call"),
          status: "cancelled",
          rawOutput: "Claude's automatic check refused this call.\nDeletes a."
        }
      },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  }))

test("an engineer's refusal or a withdrawn permission cancels a Claude tool call", (sdk, driver) =>
  Effect.gen(function* () {
    for (const how of ["reject", "withdraw"] as const) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* driver.open(openOptions)
          yield* session.startTurn(turn)
          const input = { file_path: "/repo/a", content: "example" }
          sdk.output.enqueue({
            type: "assistant",
            message: {
              id: "reply",
              content: [{ type: "tool_use", id: "tool", name: "Write", input }]
            }
          })
          const signal = new AbortController()
          const answer = yield* asked(sdk, { signal: signal.signal }, "Write", input)
          const found = yield* Stream.runHead(
            Stream.filter(session.events, (e) => e.type === "permission_requested")
          )
          if (found._tag !== "Some" || found.value.type !== "permission_requested")
            return assert.fail("not asked")
          if (how === "reject")
            yield* found.value.answer({ outcome: "selected", optionId: "reject_once" })
          else signal.abort()
          partialDeepStrictEqual(yield* Fiber.join(answer), { behavior: "deny" })
          sdk.output.enqueue({
            type: "user",
            message: {
              content: [
                { type: "tool_result", tool_use_id: "tool", is_error: true, content: "Declined" }
              ]
            }
          })
          sdk.output.enqueue(ok)
          const events = yield* untilEnd(session)
          assert.deepStrictEqual(
            events.flatMap((event) =>
              event.type === "update" && event.update.sessionUpdate === "tool_call_update"
                ? [event.update.status]
                : []
            ),
            ["cancelled"]
          )
        })
      )
    }
  }))

test("idle process exit fails the stream without inventing a turn", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.output.close()
    const events: unknown[] = []
    const error = yield* Effect.flip(
      Stream.runForEach(session.events, (e) => Effect.sync(() => events.push(e)))
    )
    assert.strictEqual(error._tag, "AgentError")
    assert.deepStrictEqual(events, [])
  }))

/**
 * Starts a turn on a CLI that says nothing of the prompt unless the test does.
 * Ends once the turn has.
 */
const startUnsaid = Effect.fnUntraced(function* (sdk: TestSdk, session: DriverSession) {
  sdk.tells = "nothing"
  yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
  yield* settle
})
/** Everything the session reports until its stream fails, and the failure. */
const untilFailure = Effect.fnUntraced(function* (session: DriverSession) {
  const events: DriverEvent[] = []
  const error = yield* Effect.flip(
    Stream.runForEach(session.events, (event) => Effect.sync(() => events.push(event)))
  )
  return { events, error }
})
const says = (text: string, more: object = {}) => ({
  type: "assistant",
  message: { id: "reply-" + text, content: [{ type: "text", text }] },
  ...more
})
const texts = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((e) =>
    e.type === "update" &&
    e.update.sessionUpdate === "agent_message_chunk" &&
    e.update.content.type === "text"
      ? [e.update.content.text]
      : []
  )
const asked = (sdk: TestSdk, ...args: Parameters<TestSdk["ask"]>) =>
  Effect.forkChild(Effect.tryPromise({ try: () => sdk.ask(...args), catch: sdkFailure }), {
    startImmediately: true
  })
/** Time for promises and fibers to get as far as they can without the clock. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.promise(() => setImmediate())
})
const never = () => new Promise<never>(() => {})

test("a change whose outcome is unknown gives up the process", (sdk, driver) =>
  Effect.gen(function* () {
    for (const how of ["time", "interruption", "no mode named"]) {
      const session = yield* driver.open(openOptions)
      // The CLI may have applied it all the same.
      sdk.setMode = how === "no mode named" ? async () => undefined : never
      const change = yield* Effect.forkChild(
        Effect.exit(session.setConfig({ mode: "acceptEdits" })),
        { startImmediately: true }
      )
      yield* settle
      if (how === "interruption") yield* Fiber.interrupt(change)
      else {
        yield* TestClock.adjust("15 seconds")
        assert.strictEqual((yield* Fiber.join(change))._tag, "Failure", how)
      }
      const { events } = yield* untilFailure(session)
      // So the stored config stays the one before, for the next process.
      assert.deepStrictEqual(events, [], how)
      assert.strictEqual((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
      assert.strictEqual(
        (yield* Effect.flip(session.setConfig({ mode: "default" })))._tag,
        "AgentError"
      )
    }
  }))

test("a model change whose outcome is unknown gives up the process", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    sdk.setModel = never
    const change = yield* Effect.forkChild(
      Effect.flip(session.setConfig({ mode: "default", model: "opus" })),
      { startImmediately: true }
    )
    yield* TestClock.adjust("15 seconds")
    assert.strictEqual((yield* Fiber.join(change))._tag, "AgentError")
    assert.deepStrictEqual((yield* untilFailure(session)).events, [])
  }))

test("no turn starts before a change of mode is confirmed", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const answer = Promise.withResolvers<{ mode: "default" }>()
    sdk.setMode = () => answer.promise
    yield* session.setConfig({ mode: "default", model: "opus" })
    const change = yield* Effect.forkChild(session.setConfig({ mode: "plan", model: "opus" }), {
      startImmediately: true
    })
    const starting = yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
    yield* settle
    assert.deepStrictEqual(sdk.inputs, [])
    answer.resolve({ mode: "default" })
    assert.deepStrictEqual(yield* Fiber.join(change), { mode: "default", model: "opus" })
    yield* Fiber.join(starting)
    assert.strictEqual((yield* sdk.received(1)).length, 1)
  }))

test("a mode that is not offered is set back, with a notice", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "acceptEdits" } })
    yield* session.startTurn(turn)
    sdk.output.enqueue({ type: "system", subtype: "init", permissionMode: "auto" })
    // Sent before the CLI had been told.
    sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "auto" })
    sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "acceptEdits" })
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    partialDeepStrictEqual(events, [
      { type: "update", update: { sessionUpdate: "notice", severity: "warning" } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
    assert.strictEqual(events.length, 2)
    assert.deepStrictEqual(noticeTexts(events), [
      {
        title:
          'Claude Code switched to the permission mode "Auto", which you did not choose. It is back in "Accept edits".',
        description: undefined
      }
    ])
    assert.ok(sdk.calls.includes("acceptEdits"))
  }))

test("a process that stays in a mode that is not offered is given up", (sdk, driver) =>
  Effect.gen(function* () {
    for (const answer of [
      async () => ({ mode: "auto" as const }),
      async () => undefined,
      () => Promise.reject(new Error("no")),
      never
    ]) {
      sdk.setMode = answer
      const session = yield* driver.open(openOptions)
      yield* session.startTurn(turn)
      sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "bypassPermissions" })
      yield* settle
      yield* TestClock.adjust("15 seconds")
      const { events } = yield* untilFailure(session)
      assert.ok(!events.some((e) => e.type === "config_changed"))
      partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
    }
  }))

test("a process that starts in another mode than asked is corrected or refused", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.handshake = { current_permission_mode: "acceptEdits" }
    yield* driver.open(openOptions)
    assert.deepStrictEqual(sdk.calls, ["query", "default"])
    sdk.setMode = async () => ({ mode: "acceptEdits" })
    assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentError")
    assert.strictEqual(sdk.calls.at(-1), "close")
  }))

test("a status message reports a change the agent made itself", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "plan" })
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "config_changed", config: { mode: "plan" } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  }))

test("what a hook says of id and mode is known before the request that follows", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    yield* Effect.promise(() =>
      sdk.hook({ session_id: "secret-id", permission_mode: "acceptEdits" })
    )
    const answer = yield* asked(
      sdk,
      {
        title: "Run it for secret-id?",
        toolUseID: "call-secret-id"
      },
      "mcp__secret-id__x"
    )
    yield* settle
    yield* session.interrupt
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(events.slice(0, 2), [
      { type: "native_session_id", nativeSessionId: "secret-id" },
      { type: "config_changed", config: { mode: "acceptEdits" } }
    ])
    partialDeepStrictEqual(events.slice(2), [
      {
        type: "permission_requested",
        subject: { toolCall: { toolCallId: ownId("call-secret-id") } }
      },
      { type: "permission_withdrawn", toolCallId: ownId("call-secret-id") }
    ])
    assert.ok(!JSON.stringify(events.slice(1)).includes("secret-id"))
    partialDeepStrictEqual(yield* Fiber.join(answer), { behavior: "deny" })
  }))

test("answers AskUserQuestion by original question and label, and honours withdrawal", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.output.enqueue(says("before", { session_id: "secret-id" }))
    const options = [
      { label: "A", description: "First" },
      { label: "B secret-id", description: "Second", preview: "example" }
    ]
    const input = {
      questions: [
        { header: "First", question: "Which secret-id?", options, multiSelect: true },
        { header: "Next", question: "What else?", options, multiSelect: false }
      ]
    }
    for (const withdraw of [false, true]) {
      const abort = new AbortController()
      const reply = yield* asked(sdk, { signal: abort.signal }, "AskUserQuestion", input)
      const event = (yield* session.events.pipe(
        Stream.takeUntil((e) => e.type === "question_requested"),
        Stream.runCollect
      )).at(-1)
      assert.ok(event?.type === "question_requested")
      assert.strictEqual(event.toolCallId, ownId("tool"))
      assert.ok(!JSON.stringify(event).includes("secret-id"))
      partialDeepStrictEqual(event.questions, [
        {
          question: "Which [session]?",
          options: [{ label: "A" }, { label: "B [session]", preview: "example" }],
          multiSelect: true,
          allowOther: true
        },
        { question: "What else?", multiSelect: false, allowOther: true }
      ])
      if (withdraw) abort.abort()
      yield* event.answer({
        outcome: "answered",
        answers: [{ selected: [1, 0] }, { selected: [], other: "Custom" }]
      })
      yield* event.answer({ outcome: "cancelled" })
      const result = yield* Fiber.join(reply)
      if (withdraw) assert.strictEqual(result?.behavior, "deny")
      else
        assert.deepStrictEqual(result, {
          behavior: "allow",
          updatedInput: {
            ...input,
            answers: { "Which secret-id?": "B secret-id, A", "What else?": "Custom" }
          }
        })
    }
    sdk.output.enqueue(ok)
    assert.deepStrictEqual<unknown>(yield* untilEnd(session), [
      { type: "question_withdrawn", toolCallId: ownId("tool") },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  }))

test("a request waits for the messages the CLI sent before it", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    sdk.output.enqueue(says("before", { session_id: "secret-id" }))
    sdk.output.enqueue({ type: "system", subtype: "status", permissionMode: "plan" })
    yield* asked(sdk, { title: "Run secret-id?" })
    yield* settle
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(
      events.map((e) => e.type),
      [
        "native_session_id",
        "update",
        "config_changed",
        "permission_requested",
        "permission_withdrawn",
        "turn_ended"
      ]
    )
    partialDeepStrictEqual(events[3], { title: "Run [session]?" })
  }))

test("nobody is asked outside a turn, or once it was cancelled", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    partialDeepStrictEqual(yield* Fiber.join(yield* asked(sdk)), { behavior: "deny" })
    yield* session.startTurn(turn)
    yield* session.interrupt
    partialDeepStrictEqual(yield* Fiber.join(yield* asked(sdk)), { behavior: "deny" })
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "turn_ended", stopReason: "cancelled" }
    ])
  }))

test("a tool call resumed at the start does not end or fill the user's turn", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.handshake = { resumes_deferred_tool: true }
    const session = yield* driver.open(openOptions)
    yield* startUnsaid(sdk, session)
    const { user_message_uuid: _, ...anonymous } = ok
    sdk.output.enqueue(says("from before"))
    partialDeepStrictEqual(yield* Fiber.join(yield* asked(sdk)), { behavior: "deny" })
    sdk.output.enqueue({ ...anonymous, queued_turn_count: 1 })
    sdk.output.enqueue(says("mine"))
    sdk.output.enqueue(ok)
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(texts(events), ["mine"])
    partialDeepStrictEqual(events.at(-1), { stopReason: "end_turn" })
  }))

test("only what answers the user's message is in the user's turn", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.tells = "nothing"
    const session = yield* driver.open(openOptions)
    const starting = yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
    const { user_message_uuid: _, ...anonymous } = ok
    yield* settle
    // The CLI still works on something of its own.
    const capabilities = ["msg_lifecycle_v1"]
    sdk.output.enqueue({ type: "system", subtype: "init", capabilities })
    sdk.output.enqueue(says("other 1"))
    sdk.lifecycle("queued")
    sdk.output.enqueue(anonymous)
    sdk.lifecycle("started", "another")
    sdk.output.enqueue(says("other 2"))
    sdk.output.enqueue({ ...ok, user_message_uuid: "another" })
    sdk.lifecycle("started")
    // Takes up another message during the turn. It may or may not join it.
    sdk.lifecycle("started", "another")
    sdk.output.enqueue(says("mine 1"))
    sdk.output.enqueue(says("other 3", { user_message_uuid: "another" }))
    sdk.output.enqueue(says("other 4"))
    sdk.output.enqueue(says("mine 2", { user_message_uuids: [messageId, "another"] }))
    sdk.output.enqueue(ok)
    yield* Fiber.join(starting)
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(texts(events), ["mine 1", "mine 2"])
    partialDeepStrictEqual(events.at(-1), { stopReason: "end_turn" })
  }))

test("a prompt that the CLI reports as over ends its turn without a result", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.tells = "nothing"
    const session = yield* driver.open(openOptions)
    for (const [state, end] of [
      ["cancelled", { stopReason: "cancelled" }],
      ["completed", { stopReason: "end_turn" }],
      ["discarded", { stopReason: "error" }]
    ] as const) {
      const starting = yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
      yield* settle
      sdk.lifecycle("queued")
      // Not about this one.
      sdk.lifecycle(state, "another")
      yield* Fiber.join(starting)
      yield* TestClock.adjust("1 minute")
      assert.strictEqual(
        (yield* Effect.flip(session.startTurn(turn))).message,
        "A turn is already active."
      )
      sdk.lifecycle(state)
      yield* settle
      yield* TestClock.adjust("2 seconds")
      partialDeepStrictEqual(yield* untilEnd(session), [{ type: "turn_ended", ...end }])
    }
  }))

test("a result that follows the report that the prompt is over still counts", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    // The CLI does it in this order for a prompt that joined a running turn.
    yield* session.startTurn(turn)
    sdk.lifecycle("completed")
    yield* settle
    yield* TestClock.adjust("1 second")
    sdk.output.enqueue({ ...ok, stop_reason: "max_tokens" })
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "turn_ended", stopReason: "max_tokens" }
    ])
    // Nor does the report reach into the next turn.
    yield* session.startTurn(turn)
    yield* TestClock.adjust("1 minute")
    sdk.output.enqueue(says("fine"))
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(texts(yield* untilEnd(session)), ["fine"])
  }))

test("the result of another turn changes nothing for one that has begun", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const { user_message_uuid: _, ...anonymous } = ok
    sdk.output.enqueue(says("mine 1"))
    sdk.output.enqueue({ ...ok, user_message_uuid: "another" })
    sdk.output.enqueue(says("mine 2"))
    sdk.output.enqueue(says("other", { user_message_uuid: "another" }))
    sdk.output.enqueue({ ...anonymous, origin: { kind: "task-notification" } })
    sdk.output.enqueue(says("mine 3"))
    sdk.output.enqueue(anonymous)
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(texts(events), ["mine 1", "mine 2", "mine 3"])
    partialDeepStrictEqual(events.at(-1), { stopReason: "end_turn" })
  }))

test("nothing the CLI writes itself gets into a notice or an error", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const raw = "me@example.com acct-123"
    sdk.output.enqueue({ type: "system", subtype: "informational", content: raw, level: "warning" })
    sdk.reports(raw)
    yield* Effect.promise((signal) => {
      const { onElicitation } = sdk.options
      assert.ok(onElicitation)
      return onElicitation({ serverName: raw, message: raw }, { signal, requestId: "r" })
    })
    yield* Fiber.join(yield* asked(sdk, { requiresUserInteraction: true } as object, raw))
    sdk.setMode = async () => undefined
    sdk.reports(raw)
    const { events, error } = yield* untilFailure(session)
    assert.ok(!/example|acct/.test(JSON.stringify([events, error])), JSON.stringify(events))
    assert.deepStrictEqual(
      events.map((e) => (e.type === "update" ? e.update.sessionUpdate : e.type)),
      ["notice", "notice", "notice", "retired", "turn_ended"]
    )
  }))

test("a late answer to one turn's interrupt leaves the next turn alone", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const late = Promise.withResolvers<undefined>()
    sdk.interrupt = () => late.promise
    const stopping = yield* Effect.forkChild(Effect.exit(session.interrupt), {
      startImmediately: true
    })
    sdk.output.enqueue(ok)
    partialDeepStrictEqual(yield* untilEnd(session), [{ stopReason: "cancelled" }])
    yield* session.startTurn(turn)
    late.reject(new Error("too late"))
    yield* Fiber.join(stopping)
    yield* TestClock.adjust("1 minute")
    sdk.output.enqueue(says("fine"))
    sdk.output.enqueue(ok)
    partialDeepStrictEqual(yield* untilEnd(session), [
      { type: "update" },
      { stopReason: "end_turn" }
    ])
  }))

test("a prompt that the CLI does not take fails in time, without an ended turn", (sdk, driver) =>
  Effect.gen(function* () {
    for (const reads of [false, true]) {
      sdk.deaf = !reads
      sdk.tells = "nothing"
      const session = yield* driver.open(openOptions)
      // Written by the SDK is not enough from a CLI that says what it has.
      if (reads) sdk.lifecycle("started", "another")
      yield* settle
      const starting = yield* Effect.forkChild(Effect.flip(session.startTurn(turn)), {
        startImmediately: true
      })
      yield* settle
      yield* TestClock.adjust("29 seconds")
      assert.strictEqual(starting.pollUnsafe(), undefined)
      yield* TestClock.adjust("1 second")
      assert.strictEqual((yield* Fiber.join(starting))._tag, "AgentError")
      // It may take it yet, so nothing more is sent to this process.
      assert.deepStrictEqual((yield* untilFailure(session)).events, [])
    }
  }))

test("takes a prompt for accepted once it is written to a CLI that does not say", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.tells = "nothing"
    const session = yield* driver.open(openOptions)
    const starting = yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
    yield* settle
    assert.strictEqual(starting.pollUnsafe(), undefined)
    yield* TestClock.adjust("2 seconds")
    yield* Fiber.join(starting)
    sdk.output.enqueue(says("mine"))
    sdk.output.enqueue(ok)
    assert.deepStrictEqual(texts(yield* untilEnd(session)), ["mine"])
  }))

test("a turn whose process dies before taking the prompt ends once, by its event", (sdk, driver) =>
  Effect.gen(function* () {
    sdk.deaf = true
    const session = yield* driver.open(openOptions)
    const starting = yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
    yield* settle
    sdk.output.close()
    yield* Fiber.join(starting)
    partialDeepStrictEqual((yield* untilFailure(session)).events, [
      { type: "turn_ended", stopReason: "error" }
    ])
  }))

test("an interrupt that is answered but ends nothing gives up the process", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    yield* session.interrupt
    yield* TestClock.adjust("8 seconds")
    assert.deepStrictEqual((yield* untilFailure(session)).events, [
      { type: "retired" },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
  }))

test("an MCP server's question is declined with a notice", (sdk, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const { onElicitation } = sdk.options
    assert.ok(onElicitation)
    const answer = yield* Effect.promise((signal) =>
      onElicitation({ serverName: "files", message: "Your password?" }, { signal, requestId: "r" })
    )
    assert.deepStrictEqual(answer, { action: "decline" })
    sdk.output.enqueue(ok)
    partialDeepStrictEqual(yield* untilEnd(session), [
      { update: { sessionUpdate: "notice", severity: "warning" } },
      { type: "turn_ended" }
    ])
  }))
