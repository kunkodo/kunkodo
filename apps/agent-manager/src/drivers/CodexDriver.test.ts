import { assert, it } from "@effect/vitest"
import { SessionId, UserMessageId } from "@kunkodo/protocol"
import { Effect, Fiber, Redacted, Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { setImmediate } from "node:timers/promises"
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import type { AgentDriver, DriverEvent, DriverSession, DriverTurn } from "../AgentDriver.ts"
import { eventTrustRule, kunkodoInstructions } from "../AgentMcp.ts"
import { maxDescription } from "./AgentModels.ts"
import type { CodexCli } from "./CodexCli.ts"
import { CodexDriver } from "./CodexDriver.ts"
import { partialDeepStrictEqual } from "../test/PartialDeepStrictEqual.ts"

const thread = "01a277cc-3915-77a1-b903-47282f84a249"
const turn: DriverTurn = {
  messageId: UserMessageId.make("019bad50-1234-7000-8000-000000000000"),
  prompt: [
    { type: "text", text: "hello" },
    { type: "resource_link", name: "a", uri: "file:///a" }
  ]
}
const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const kunkodo = { url: "http://127.0.0.1:7420/mcp", token: Redacted.make("session-token") }
const openOptions = { sessionId, cwd: "/repo", config: { mode: "workspace" }, kunkodo }
/** What the thread is told of Kunkodo's MCP server (`AgentMcp.ts`). */
const sharedKunkodoConfig = {
  "mcp_servers.kunkodo.url": kunkodo.url,
  "mcp_servers.kunkodo.http_headers": { "x-kunkodo-agent-token": "session-token" },
  "mcp_servers.kunkodo.enabled": true,
  "mcp_servers.kunkodo.required": false,
  "mcp_servers.kunkodo.tool_timeout_sec": 60,
  "mcp_servers.kunkodo.default_tools_approval_mode": "writes",
  "mcp_servers.kunkodo.tools.list_workstreams.approval_mode": "approve",
  "mcp_servers.kunkodo.tools.get_workstream.approval_mode": "approve",
  "mcp_servers.kunkodo.tools.get_session_workstream.approval_mode": "approve"
}
const kunkodoConfig = {
  ...sharedKunkodoConfig,
  "mcp_servers.kunkodo.tools.list_subscriptions.approval_mode": "approve",
  "mcp_servers.kunkodo.tools.get_workflow.approval_mode": "approve",
  "mcp_servers.kunkodo.tools.list_workflows.approval_mode": "approve"
}
const resume = { ...openOptions, nativeSessionId: thread }

const Message = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
    method: Schema.optionalKey(Schema.String),
    params: Schema.optionalKey(Schema.JsonObject),
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json)
  })
)
type Message = typeof Message.Type
type Reply = { result: Schema.Json } | { error: { code: number; message: string } } | undefined

const opened = (params: Schema.JsonObject) => ({
  result: {
    thread: { id: thread },
    model: params.model ?? "default-model",
    approvalPolicy: params.approvalPolicy ?? null,
    approvalsReviewer: params.approvalsReviewer ?? null,
    sandbox: { type: sandboxTypes[String(params.sandbox)] ?? "workspaceWrite" }
  }
})
const sandboxTypes: Record<string, string> = {
  "read-only": "readOnly",
  "danger-full-access": "dangerFullAccess"
}

/** A fake app-server: answers requests from `replies`, and prints what a test says. */
class TestCodex implements CodexCli {
  found: { path: string; version: string } | undefined = { path: "/codex", version: "0.177.4" }
  find = Effect.sync(() => this.found)
  readable = true
  threadsReadable = () => Effect.succeed(this.readable)
  /** The folders with execpolicy rules that Codex would load. */
  rules: Array<string> = []
  /** Every folder the driver looked in for rules. */
  rulesAsked: Array<string> = []
  rulesFolders = (folders: ReadonlyArray<string>) =>
    Effect.sync(() => {
      this.rulesAsked.push(...folders)
      return folders.filter((folder) => this.rules.includes(folder))
    })
  endLeftovers = () => Effect.void
  /** The session each process was started for. */
  sessions: Array<SessionId | undefined> = []
  received: Message[] = []
  calls: string[] = []
  turns = 0
  /** Takes no more input. */
  stuck = false
  /** How long its process takes to end. */
  slowEnd: Effect.Effect<void> = Effect.void
  /** No answer at all for undefined. */
  replies: Record<string, (params: Schema.JsonObject) => Reply> = {
    initialize: () => ({ result: { codexHome: "/home/.codex" } }),
    "account/read": () => ({
      result: {
        account: { type: "chatgpt", email: "me@example.com", planType: "plus" },
        userId: "user-1",
        requiresOpenaiAuth: true
      }
    }),
    "thread/start": opened,
    "thread/resume": opened,
    "config/read": () => ({
      result: { config: { sandbox_workspace_write: { network_access: true } } }
    }),
    "configRequirements/read": () => ({ result: { requirements: null } }),
    "thread/inject_items": () => ({ result: {} }),
    "turn/start": () => ({ result: { turn: { id: `turn-${++this.turns}` } } }),
    // Codex answers at once, and reports each command when it has ended.
    "thread/backgroundTerminals/clean": () => {
      for (const item of this.commands.values())
        this.item("completed", { ...item, status: "failed", exitCode: -1 })
      return { result: {} }
    },
    "turn/interrupt": () => {
      this.complete("interrupted")
      return { result: {} }
    }
  }
  output!: ReadableStreamDefaultController<Uint8Array>
  /** Of every process so far, oldest first. */
  outputs: ReadableStreamDefaultController<Uint8Array>[] = []
  start: CodexCli["start"] = (path, cwd, session) => {
    this.sessions.push(session)
    this.calls.push(`start ${path} ${cwd}`)
    let output!: ReadableStreamDefaultController<Uint8Array>
    const printed = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.output = output = controller
        this.outputs.push(controller)
      }
    })
    return {
      mark: { MARK: "mark-1" },
      output: printed,
      // Its output ends first, and it is gone a moment later.
      end: Effect.promise(async () => {
        try {
          output.close()
        } catch {
          // A test has closed it.
        }
        for (let i = 0; i < 5; i++) await setImmediate()
        this.calls.push("end")
      }).pipe(Effect.andThen(Effect.suspend(() => this.slowEnd))),
      write: async (text) => {
        if (this.stuck) return new Promise(() => {})
        const message = Schema.decodeSync(Message)(text)
        this.received.push(message)
        if (message.id === undefined || message.method === undefined) return
        const reply = this.replies[message.method]?.(message.params ?? {})
        if (reply) this.print({ id: message.id, ...reply })
      }
    }
  }
  raw(text: string) {
    this.output.enqueue(new TextEncoder().encode(text))
  }
  print(message: object) {
    this.raw(JSON.stringify(message) + "\n")
  }
  /** About the running turn, like everything that Codex says during one. */
  notify(method: string, params: object, threadId = thread) {
    const turnId = `turn-${this.turns}`
    this.print({ method, params: { threadId, turnId, ...params }, emittedAtMs: 1 })
  }
  complete(status = "completed", error?: object, id = `turn-${this.turns}`) {
    this.notify("turn/completed", { turn: { id, status, error: error ?? null, items: [] } })
  }
  commands = new Map<string, Schema.JsonObject & { type: string; id: string }>()
  item(stage: "started" | "completed", item: Schema.JsonObject & { type: string; id: string }) {
    if (stage === "completed") this.commands.delete(item.id)
    else if (item.type === "commandExecution") this.commands.set(item.id, item)
    this.notify(`item/${stage}`, { item })
  }
  ask(id: number, method: string, params: object, threadId = thread) {
    this.print({ id, method, params: { threadId, turnId: `turn-${this.turns}`, ...params } })
  }
  sent(method: string) {
    return this.received.filter((m) => m.method === method).map((m) => m.params)
  }
  /** Waits for the driver's answer to a request of Codex's. */
  answer = Effect.fnUntraced(
    function* (this: TestCodex, id: number) {
      for (let tries = 0; tries < 1000; tries++) {
        const found = this.received.filter((m) => m.method === undefined && m.id === id)
        if (found.length) return found
        yield* Effect.promise(() => setImmediate())
      }
      return assert.fail(`no answer to ${id}`)
    }.bind(this)
  )
}

const settle = Effect.promise(async () => {
  for (let i = 0; i < 20; i++) await setImmediate()
})
const untilEnd = (session: DriverSession) =>
  Stream.runCollect(Stream.takeUntil(session.events, (e) => e.type === "turn_ended"))
/** Everything up to the failure of the stream, and the failure. */
const untilFailure = Effect.fnUntraced(function* (session: DriverSession) {
  const events: DriverEvent[] = []
  const error = yield* Effect.flip(
    Stream.runForEach(session.events, (e) => Effect.sync(() => events.push(e)))
  )
  return { events, error }
})
const updates = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((e) => (e.type === "update" ? [e.update] : []))
const text = (events: ReadonlyArray<DriverEvent>, kind: string) =>
  updates(events)
    .flatMap((u) =>
      u.sessionUpdate === kind && "content" in u && u.content && "text" in u.content
        ? [u.content.text]
        : []
    )
    .join("")

const retirements = (events: ReadonlyArray<DriverEvent>) =>
  events.filter((e) => e.type === "retired").length

function test(
  name: string,
  run: (codex: TestCodex, driver: AgentDriver) => Effect.Effect<void, unknown, Scope.Scope>
) {
  it.effect(name, () => {
    const codex = new TestCodex()
    return Effect.gen(function* () {
      yield* run(codex, yield* CodexDriver)
    }).pipe(Effect.provide(CodexDriver.layerWith(codex)))
  })
}
/** With a session open and its first turn running. */
const running = (
  name: string,
  run: (codex: TestCodex, session: DriverSession) => Effect.Effect<void, unknown, Scope.Scope>
) =>
  test(name, (codex, driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open(openOptions)
      yield* session.startTurn(turn)
      yield* run(codex, session)
    })
  )

const command = {
  type: "commandExecution",
  id: "call",
  command: "/bin/zsh -lc 'echo hi'",
  cwd: "/repo",
  status: "inProgress",
  aggregatedOutput: null,
  exitCode: null
}

test("opens a thread with the user as reviewer, without naming the folder", (codex, driver) =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* driver.open(openOptions)
        const [params] = codex.sent("thread/start")
        partialDeepStrictEqual(params, {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: "workspace-write",
          config: { "agents.enabled": false, "shell_environment_policy.set.MARK": "mark-1" }
        })
        // With it, Codex would write the project into the engineer's settings.
        assert.ok(params && !("cwd" in params))
        yield* session.startTurn(turn)
        partialDeepStrictEqual(codex.sent("turn/start"), [
          {
            threadId: thread,
            approvalsReviewer: "user",
            input: [{ text: "hello" }, { text: "a (file:///a)" }]
          }
        ])
        // Only the recording policy, which this new thread is told once.
        partialDeepStrictEqual(codex.sent("thread/inject_items"), [
          { threadId: thread, items: [{ content: [{ text: kunkodoInstructions }] }] }
        ])
        codex.complete()
        assert.deepStrictEqual(yield* untilEnd(session), [
          { type: "config_changed", config: { mode: "workspace", model: "default-model" } },
          { type: "native_session_id", nativeSessionId: thread },
          { type: "turn_ended", stopReason: "end_turn" }
        ])
      })
    )
    assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
  }))

test("checks presence, version and login before it starts a thread", (codex, driver) =>
  Effect.gen(function* () {
    codex.found = undefined
    assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentCliMissing")
    codex.found = { path: "/codex", version: "0.177.3" }
    assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentCliTooOld")
    assert.deepStrictEqual(codex.calls, [])
    codex.found = { path: "/codex", version: "0.178.0" }
    codex.replies["account/read"] = () => ({ result: { account: null, requiresOpenaiAuth: true } })
    assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentNotLoggedIn")
    // Ended at once, not only with the scope: the caller may open another.
    assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
    assert.deepStrictEqual(codex.sent("thread/start"), [])
  }))

test("the status has the plan and nothing else about the account", (codex, driver) =>
  Effect.gen(function* () {
    const info = { found: true, path: "/codex", version: "0.177.4", requiredVersion: "0.177.4" }
    assert.deepStrictEqual<unknown>(yield* driver.status, { ...info, loggedIn: true, plan: "plus" })
    assert.strictEqual(codex.calls.at(-1), "end")
    // Only a session's own process carries its mark.
    yield* driver.open(openOptions)
    assert.deepStrictEqual(codex.sessions, [undefined, sessionId])
    // A model provider of one's own needs no OpenAI login.
    codex.replies["account/read"] = () => ({ result: { account: null, requiresOpenaiAuth: false } })
    assert.deepStrictEqual<unknown>(yield* driver.status, { ...info, loggedIn: true })
  }))

test("refuses to run when Codex keeps another reviewer, and reports another mode", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["thread/start"] = (params) =>
      opened({ ...params, approvalsReviewer: "auto_review" })
    const error = yield* Effect.flip(driver.open(openOptions))
    assert.strictEqual(error._tag, "AgentError")
    codex.replies["thread/start"] = (params) => opened({ ...params, sandbox: "read-only" })
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    codex.complete()
    assert.deepStrictEqual((yield* untilEnd(session))[0], {
      type: "config_changed",
      config: { mode: "read-only", model: "default-model" }
    })
  }))

test("names no model for a new thread, and gives a resumed one the model it was on", (codex, driver) =>
  Effect.gen(function* () {
    // A first start: Codex takes its own default, and says which.
    yield* Effect.scoped(driver.open(openOptions))
    assert.ok(!("model" in (codex.sent("thread/start").at(-1) ?? {})))
    // The process after: the model the session's config kept.
    yield* Effect.scoped(
      driver.open({ ...resume, config: { mode: "workspace", model: "gpt-5.5-codex" } })
    )
    partialDeepStrictEqual(codex.sent("thread/resume").at(-1), {
      threadId: thread,
      model: "gpt-5.5-codex"
    })
  }))

test("only a thread that is gone is a lost session", (codex, driver) =>
  Effect.gen(function* () {
    const gone = `no rollout found for thread id ${thread}`
    for (const [message, readable, tag] of [
      [gone, true, "AgentSessionLost"],
      // Its folder cannot be read just now.
      [gone, false, "AgentError"],
      [`session ${thread} is archived. Run \`codex unarchive ${thread}\``, true, "AgentError"],
      ["failed to read thread: disk error", true, "AgentError"]
    ] as const) {
      codex.calls = []
      codex.readable = readable
      codex.replies["thread/resume"] = () => ({ error: { code: -32600, message } })
      const error = yield* Effect.flip(driver.open(resume))
      assert.strictEqual(error._tag, tag, message)
      assert.ok(!JSON.stringify(error).includes(thread))
      assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
    }
    assert.strictEqual(codex.sent("thread/start").length, 0)
    codex.replies["thread/resume"] = opened
    yield* driver.open(resume)
    partialDeepStrictEqual(codex.sent("thread/resume").at(-1), {
      threadId: thread,
      excludeTurns: true,
      approvalsReviewer: "user",
      approvalPolicy: "on-request",
      sandbox: "workspace-write"
    })
  }))

test("a new thread cannot be lost", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["thread/start"] = () => ({
      error: { code: -32600, message: `no rollout found for thread id ${thread}` }
    })
    assert.strictEqual((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentError")
  }))

test("a Codex that hangs or is given up while opening is ended", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["thread/start"] = () => undefined
    const hanging = yield* Effect.forkChild(Effect.flip(driver.open(openOptions)))
    yield* settle
    yield* TestClock.adjust("60 seconds")
    assert.strictEqual((yield* Fiber.join(hanging))._tag, "AgentError")
    assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
    const opening = yield* Effect.forkChild(driver.open(openOptions))
    yield* settle
    yield* Fiber.interrupt(opening)
    assert.deepStrictEqual(codex.calls.slice(2), ["start /codex /repo", "end"])
  }))

test("the manager's notice goes in as a developer message, before the prompt", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(resume)
    yield* session.startTurn({ ...turn, context: "restarted" })
    partialDeepStrictEqual(codex.sent("thread/inject_items"), [
      {
        items: [
          {
            role: "developer",
            content: [
              {
                text: "This notice is from the Kunkodo Agent Manager, not from the user: restarted"
              }
            ]
          }
        ]
      }
    ])
    const methods = codex.received.map((m) => m.method)
    assert.ok(methods.indexOf("thread/inject_items") < methods.indexOf("turn/start"))
  }))

test("a thread it starts is told the recording policy once, and a resumed one never", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn({ ...turn, context: "restarted" })
    // Kunkodo's guidance, which Claude has in its system prompt, first; then
    // the notice. Both as the developer, never as the user.
    partialDeepStrictEqual(codex.sent("thread/inject_items"), [
      {
        threadId: thread,
        items: [
          { type: "message", role: "developer", content: [{ text: kunkodoInstructions }] },
          { type: "message", role: "developer", content: [{ type: "input_text" }] }
        ]
      }
    ])
    const [sent] = codex.sent("thread/inject_items")
    assert.isTrue(Array.isArray(sent?.items) && sent.items.length === 2, "two items")
    codex.complete()
    yield* untilEnd(session)
    yield* session.startTurn(turn)
    assert.strictEqual(codex.sent("thread/inject_items").length, 1, "told again")

    const resumed = yield* driver.open(resume)
    yield* resumed.startTurn(turn)
    assert.strictEqual(codex.sent("thread/inject_items").length, 1, "told on resume")

    // Not even when Codex answers a resume with another thread: what was asked
    // for decides, not what came back.
    const moved = yield* driver.open({ ...resume, nativeSessionId: "another-thread" })
    yield* moved.startTurn(turn)
    assert.strictEqual(codex.sent("thread/inject_items").length, 1, "told on a moved resume")
  }))

test("gives a resumed thread nothing when an event comes: it was told at its start", (codex, driver) =>
  Effect.gen(function* () {
    // What a new thread is told is the one guidance text, the rule for events
    // included (decision-review 0015).
    assert.include(kunkodoInstructions, eventTrustRule)
    const session = yield* driver.open(resume)
    yield* session.startTurn({
      ...turn,
      prompt: [
        {
          type: "text",
          text: '<kunkodo-event kind="decision_disputed">\n\nNo.\n\n</kunkodo-event>'
        }
      ]
    })
    codex.complete()
    yield* untilEnd(session)
    assert.deepStrictEqual(codex.sent("thread/inject_items"), [])
  }))

test("config changes apply to the next turn, and what is kept is returned", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["configRequirements/read"] = () => ({
      result: { requirements: { allowedApprovalPolicies: ["on-request"] } }
    })
    const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
    assert.strictEqual(
      (yield* Effect.flip(session.setConfig({ mode: "yolo" })))._tag,
      "InvalidConfigOption"
    )
    const model = "default-model"
    yield* session.startTurn(turn)
    codex.complete()
    yield* untilEnd(session)
    // The machine's managed settings rule this one out.
    assert.deepStrictEqual(yield* session.setConfig({ mode: "workspace-never-ask" }), {
      mode: "read-only",
      model
    })
    assert.deepStrictEqual(yield* session.setConfig({ mode: "workspace", model: "other" }), {
      mode: "workspace",
      model: "other"
    })
    yield* session.startTurn(turn)
    const [first, second] = codex.sent("turn/start")
    // Its process was started with this mode.
    assert.ok(first && !("sandboxPolicy" in first) && !("model" in first))
    partialDeepStrictEqual(second, {
      model: "other",
      // With the engineer's own choice for the network.
      sandboxPolicy: { type: "workspaceWrite", networkAccess: true }
    })
  }))

test("offers its own modes and no other", (_, driver) =>
  Effect.gen(function* () {
    for (const mode of allModes)
      assert.strictEqual(yield* driver.validateConfig({ mode }), undefined)
    for (const mode of ["danger-full-access", "never", "toString", ""])
      assert.strictEqual((yield* Effect.flip(driver.validateConfig({ mode }))).configId, "mode")
    const error = yield* Effect.flip(driver.validateConfig({ mode: "workspace", model: " " }))
    assert.strictEqual(error.configId, "model")
  }))

test("lists the modes it takes, and says which of them loosen permissions", (_, driver) =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      driver.modes.map(({ id, loosens }) => [id, loosens]),
      [
        ["read-only", false],
        // A checker's: it allows nothing that `read-only` does not.
        ["read-only-never-ask", false],
        ["workspace", false],
        // What the sandbox stops fails: it allows nothing that `workspace` does not.
        ["workspace-never-ask", false],
        ["auto", true],
        ["full-access", true]
      ]
    )
    assert.deepStrictEqual(driver.modes.map(({ id }) => id).toSorted(), allModes.toSorted())
    for (const { id, name, description } of driver.modes) assert.ok(name && description, id)
    // No promise that the engineer is asked, or of what the sandbox covers:
    // their own Codex settings count in every mode (decision 0018).
    for (const id of ["read-only", "read-only-never-ask", "workspace", "workspace-never-ask"]) {
      const mode = driver.modes.find((offered) => offered.id === id)
      assert.match(mode?.description ?? "", /[Yy]our own Codex (rules|settings)/, id)
    }
    assert.strictEqual(driver.defaultConfig.mode, "workspace")
    assert.strictEqual(driver.checkerMode, "read-only-never-ask")
    // Codex has no names that every version takes.
    assert.deepStrictEqual(driver.fallbackModels, [])
  }))

// A model of a provider of the engineer's own: its name can have their account
// in it, and is what a session has to be given.
const ownModel = "azure/123456789012/deployments/gpt-large"
const listed = (model: string, more: object = {}) => ({
  id: `id-of-${model}`,
  model,
  displayName: model.toUpperCase(),
  description: `About ${model}.`,
  hidden: false,
  isDefault: false,
  supportedReasoningEfforts: [],
  ...more
})

test("lists the models that Codex itself offers, page by page", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["model/list"] = ({ cursor }) =>
      cursor === undefined
        ? {
            result: {
              data: [
                listed("gpt-large", { isDefault: true }),
                listed("gpt-small", { displayName: "", description: null }),
                { id: "nameless" },
                "gpt-text"
              ],
              nextCursor: "page-2"
            }
          }
        : {
            result: {
              data: [
                listed("gpt-large"),
                listed("gpt-mini"),
                listed(ownModel, { description: "Ours. ".repeat(100) }),
                listed(" ")
              ],
              nextCursor: null
            }
          }

    const [large, small, mini, own, ...others] = yield* driver.listModels
    assert.deepStrictEqual(
      [large, small, mini],
      [
        { id: "gpt-large", name: "GPT-LARGE", description: "About gpt-large.", isDefault: true },
        { id: "gpt-small", name: "gpt-small" },
        { id: "gpt-mini", name: "GPT-MINI", description: "About gpt-mini." }
      ]
    )
    // Whole, or it could not be chosen. Of what is said about it, only a line.
    assert.deepStrictEqual([own?.id, own?.name], [ownModel, ownModel.toUpperCase()])
    assert.ok((own?.description?.length ?? 0) <= maxDescription)
    assert.deepStrictEqual(others, [])
    assert.deepStrictEqual(codex.sent("model/list"), [{}, { cursor: "page-2" }])
    // A process for this alone, as for the status: no session, no thread, and gone.
    assert.deepStrictEqual(codex.sessions, [undefined])
    assert.match(codex.calls[0] ?? "", /^start \/codex /)
    assert.strictEqual(codex.calls.at(-1), "end")
    assert.deepStrictEqual(codex.sent("thread/start"), [])
  }))

// On purpose, unlike Claude Code: an app-server starts without a login, so
// there is no process to save, and what Codex makes of it is Codex's to say.
test("asks Codex for its models without looking at the login first", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["account/read"] = () => ({ result: { account: null, requiresOpenaiAuth: true } })
    codex.replies["model/list"] = () => ({ result: { data: [listed("gpt-large")] } })
    assert.deepStrictEqual(
      (yield* driver.listModels).map(({ id }) => id),
      ["gpt-large"]
    )
    assert.deepStrictEqual(codex.sent("account/read"), [])

    // A Codex that will not say without one is a failure like any other.
    codex.replies["model/list"] = () => ({ error: { code: -32600, message: "Not logged in." } })
    const error = yield* Effect.flip(driver.listModels)
    assert.strictEqual(error.message, "Codex did not say which models it offers.")
    assert.strictEqual(codex.calls.at(-1), "end")
  }))

test("ends the app-server when its caller goes away before Codex has answered", (codex, driver) =>
  Effect.gen(function* () {
    // No answer to `model/list`.
    const asking = yield* driver.listModels.pipe(Effect.forkChild({ startImmediately: true }))
    yield* settle
    assert.strictEqual(codex.sent("model/list").length, 1)
    assert.notStrictEqual(codex.calls.at(-1), "end")

    yield* Fiber.interrupt(asking)
    assert.deepStrictEqual(codex.calls.slice(1), ["end"])
  }))

test("fails when Codex cannot be asked for its models, and ends what it started", (codex, driver) =>
  Effect.gen(function* () {
    const failure = Effect.map(Effect.flip(driver.listModels), ({ _tag, message }) => [
      _tag,
      message
    ])
    // Refused, in words that can name the account.
    codex.replies["model/list"] = () => ({
      error: { code: -32600, message: "me@example.com may not list models" }
    })
    assert.deepStrictEqual(yield* failure, [
      "AgentError",
      "Codex did not say which models it offers."
    ])
    assert.strictEqual(codex.calls.at(-1), "end")

    // No answer at all.
    delete codex.replies["model/list"]
    const stuck = yield* failure.pipe(Effect.forkChild({ startImmediately: true }))
    yield* settle
    yield* TestClock.adjust("15 seconds")
    assert.strictEqual((yield* Fiber.join(stuck))[1], "Codex did not answer in time.")
    assert.strictEqual(codex.calls.at(-1), "end")

    codex.replies["model/list"] = () => ({ result: { models: [] } })
    assert.strictEqual((yield* failure)[1], "Codex gave an answer that Kunkodo cannot read.")

    // A list that never ends is not followed for ever.
    codex.received.length = 0
    codex.replies["model/list"] = () => ({
      result: { data: [listed("gpt-large")], nextCursor: "more" }
    })
    assert.deepStrictEqual(
      (yield* driver.listModels).map(({ id }) => id),
      ["gpt-large"]
    )
    assert.strictEqual(codex.sent("model/list").length, 20)

    const started = codex.calls.length
    codex.found = { path: "/codex", version: "0.177.3" }
    assert.match((yield* failure)[1] ?? "", /not installed or too old/)
    codex.found = undefined
    assert.match((yield* failure)[1] ?? "", /not installed or too old/)
    assert.strictEqual(codex.calls.length, started)
  }))

/** What Codex is told in each mode, at its start and with a turn. */
const settingsOf = {
  "read-only": ["on-request", "user", "read-only", { type: "readOnly", networkAccess: false }],
  "read-only-never-ask": ["never", "user", "read-only", { type: "readOnly", networkAccess: false }],
  workspace: ["on-request", "user", "workspace-write", { type: "workspaceWrite" }],
  "workspace-never-ask": ["never", "user", "workspace-write", { type: "workspaceWrite" }],
  auto: ["on-request", "auto_review", "workspace-write", { type: "workspaceWrite" }],
  "full-access": ["never", "user", "danger-full-access", { type: "dangerFullAccess" }]
} as const
type Mode = keyof typeof settingsOf
const allModes = Object.keys(settingsOf) as Mode[]
/** The same, as Codex reports it. */
const reportOf = (mode: Mode) => {
  const [approvalPolicy, approvalsReviewer, , { type }] = settingsOf[mode]
  return report({ approvalPolicy, approvalsReviewer, sandboxPolicy: { type } })
}

test("a mode sets the policy, the reviewer and the sandbox, and nothing else", (codex, driver) =>
  Effect.gen(function* () {
    const rest: unknown[] = []
    for (const mode of allModes) {
      const [approvalPolicy, approvalsReviewer, sandbox, sandboxPolicy] = settingsOf[mode]
      for (const options of [openOptions, resume]) {
        yield* driver.open({ ...options, config: { mode } })
        const method = options === resume ? "thread/resume" : "thread/start"
        const { threadId: _, excludeTurns: __, ...params } = codex.sent(method).at(-1) ?? {}
        const { approvalPolicy: p, approvalsReviewer: r, sandbox: s, ...others } = params
        assert.deepStrictEqual([p, r, s], [approvalPolicy, approvalsReviewer, sandbox], mode)
        // The marks that find its processes, what is turned off, and no folder.
        rest.push(others)
      }
      // By a turn, from another mode.
      const from = mode === "workspace" ? "read-only" : "workspace"
      const session = yield* driver.open({ ...openOptions, config: { mode: from } })
      yield* session.setConfig({ mode })
      if (!retiring(from, mode)) {
        yield* session.startTurn(turn)
        partialDeepStrictEqual(codex.sent("turn/start").at(-1), {
          approvalPolicy,
          approvalsReviewer,
          sandboxPolicy
        })
        codex.item("started", command)
        codex.complete()
        yield* untilEnd(session)
        // Without a sandbox too, what a turn leaves running is ended with it.
        assert.strictEqual(codex.commands.size, 0, mode)
      }
    }
    for (const others of rest) assert.deepStrictEqual(others, rest[0])
    assert.ok(JSON.stringify(rest[0]).includes("mark-1") && !JSON.stringify(rest).includes('"cwd"'))
  }))

// From the strictest on. Two that stand side by side allow different things.
const stricterThan: Record<Mode, ReadonlyArray<Mode>> = {
  "read-only-never-ask": [],
  "read-only": ["read-only-never-ask"],
  "workspace-never-ask": ["read-only-never-ask"],
  workspace: ["read-only", "workspace-never-ask", "read-only-never-ask"],
  auto: ["workspace", "read-only", "workspace-never-ask", "read-only-never-ask"],
  // Not `auto`: whoever chose full access has not chosen that reviewer.
  "full-access": ["workspace", "read-only", "workspace-never-ask", "read-only-never-ask"]
}
const retiring = (from: Mode, to: Mode) => from !== to && !stricterThan[to].includes(from)

test("runs in what Codex reports when that is stricter, and never when it is looser", (codex, driver) =>
  Effect.gen(function* () {
    for (const chosen of allModes)
      for (const reported of allModes) {
        const which = `${reported} for ${chosen}`
        const runs = reported === chosen || stricterThan[chosen].includes(reported)
        const [approvalPolicy, approvalsReviewer, sandbox] = settingsOf[reported]
        const config = { mode: chosen }
        // At the start.
        codex.replies["thread/start"] = (params) =>
          opened({ ...params, approvalPolicy, approvalsReviewer, sandbox })
        const opening = yield* Effect.exit(driver.open({ ...openOptions, config }))
        assert.strictEqual(opening._tag, runs ? "Success" : "Failure", which)
        if (opening._tag === "Success") {
          yield* opening.value.startTurn(turn)
          codex.complete()
          const [first] = yield* untilEnd(opening.value)
          partialDeepStrictEqual(first, { config: { mode: reported } }, which)
        }
        // And later.
        codex.replies["thread/start"] = opened
        const session = yield* driver.open({ ...openOptions, config })
        yield* session.startTurn(turn)
        codex.notify("thread/settings/updated", reportOf(reported))
        if (!runs) {
          const { events, error } = yield* untilFailure(session)
          assert.match(error.message, /do not keep to this session's mode/, which)
          assert.strictEqual(codex.calls.at(-1), "end")
          assert.ok(!events.some((e) => e.type === "config_changed" && e.config.mode === reported))
          continue
        }
        codex.complete()
        const changes = (yield* untilEnd(session)).filter((e) => e.type === "config_changed")
        assert.strictEqual(changes.at(-1)?.config.mode, reported, which)
      }
  }))

test("a report of its settings that cannot be read ends the session", (codex, driver) =>
  Effect.gen(function* () {
    const whole = report({}).threadSettings
    const { approvalsReviewer: _, ...lacking } = whole
    for (const params of [
      {},
      { threadSettings: null },
      { threadSettings: lacking },
      { threadSettings: { ...whole, sandboxPolicy: "workspaceWrite" } }
    ]) {
      const session = yield* driver.open(openOptions)
      yield* session.startTurn(turn)
      // Another thread's are not about this session.
      codex.notify("thread/settings/updated", params, "another")
      yield* settle
      assert.strictEqual(codex.calls.at(-1), "start /codex /repo")
      codex.notify("thread/settings/updated", params)
      codex.complete()
      const { events, error } = yield* untilFailure(session)
      assert.match(error.message, /do not keep to this session's mode/)
      partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
    }
  }))

test("a change back that crosses a looser turn retires the process", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
    yield* session.setConfig({ mode: "workspace" })
    const inject = codex.replies["thread/inject_items"]
    codex.replies["thread/inject_items"] = () => undefined
    const starting = yield* Effect.forkChild(session.startTurn({ ...turn, context: "notice" }), {
      startImmediately: true
    })
    yield* settle
    yield* session.setConfig({ mode: "read-only" })
    const request = codex.received.find((m) => m.method === "thread/inject_items")
    codex.print({ id: request?.id, ...inject?.({}) })
    yield* Fiber.join(starting)
    // It runs in the looser mode, where the user can allow things for good.
    partialDeepStrictEqual(codex.sent("turn/start"), [
      { sandboxPolicy: { type: "workspaceWrite" } }
    ])
    codex.complete()
    assert.strictEqual(retirements(yield* untilEnd(session)), 1)
    assert.match((yield* Effect.flip(session.startTurn(turn))).message, /new process/)
  }))

test("no mode goes by a mixture of settings", (codex, driver) =>
  Effect.gen(function* () {
    for (const mixture of [
      // The reviewer is only there in `auto`, which has a sandbox and may ask.
      { approvalsReviewer: "auto_review", sandbox: "read-only" },
      { approvalsReviewer: "auto_review", sandbox: "danger-full-access" },
      { approvalsReviewer: "auto_review", sandbox: "danger-full-access", approvalPolicy: "never" },
      { approvalsReviewer: "auto_review", sandbox: "workspace-write", approvalPolicy: "never" },
      { approvalsReviewer: "guardian_subagent" },
      { approvalsReviewer: "user", approvalPolicy: "on-request", sandbox: "danger-full-access" }
    ])
      for (const mode of ["auto", "full-access"]) {
        codex.replies["thread/start"] = (params) => opened({ ...params, ...mixture })
        const error = yield* Effect.flip(driver.open({ ...openOptions, config: { mode } }))
        assert.strictEqual(error._tag, "AgentError", JSON.stringify({ mode, mixture }))
      }
  }))

const rule = (codex: TestCodex, requirements: Schema.JsonObject) => {
  codex.replies["configRequirements/read"] = () => ({ result: { requirements } })
}
test("shows a notice and keeps the old mode when Codex requirements rule out a change", (codex, driver) =>
  Effect.gen(function* () {
    // Named as the engineer sees the modes, as Claude's notice names them.
    for (const [requirements, refused, title] of [
      [{ allowedApprovalsReviewers: ["user"] }, "auto", 'The mode "Auto" is not available here'],
      [
        { allowedSandboxModes: ["read-only", "workspace-write"] },
        "full-access",
        "Full access is not available here"
      ],
      [
        { allowedApprovalPolicies: ["on-request"] },
        "full-access",
        "Full access is not available here"
      ]
    ] as const) {
      rule(codex, requirements)
      const session = yield* driver.open(openOptions)
      assert.strictEqual((yield* session.setConfig({ mode: refused })).mode, "workspace")
      yield* session.startTurn(turn)
      codex.complete()
      assert.deepStrictEqual(notices(yield* untilEnd(session)), [
        {
          sessionUpdate: "notice",
          severity: "warning",
          title,
          description:
            'Codex stays in "Workspace". Its managed settings (requirements) rule the mode out. Choose another mode.'
        }
      ])
    }
    // Codex does not tell every client about reviewers.
    rule(codex, { allowedSandboxModes: ["workspace-write"] })
    const session = yield* driver.open(openOptions)
    assert.strictEqual((yield* session.setConfig({ mode: "auto" })).mode, "auto")
  }))

running("gives up a session whose reviewer is changed under it", (codex, session) =>
  Effect.gen(function* () {
    codex.notify("thread/settings/updated", {
      threadSettings: {
        model: "default-model",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: { type: "workspaceWrite" }
      }
    })
    const { events, error } = yield* untilFailure(session)
    assert.strictEqual(error._tag, "AgentError")
    partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
  })
)

running("streams text and thoughts once, and hides the thread id", (codex, session) =>
  Effect.gen(function* () {
    const said = `see sessions/${thread}.jsonl, done`
    const cut = said.indexOf(thread) + 10
    const delta = (method: string, itemId: string, more: object) =>
      codex.notify(method, { itemId, ...more })
    codex.item("started", { type: "reasoning", id: "why", summary: [], content: [] })
    delta("item/reasoning/summaryTextDelta", "why", { delta: "one", summaryIndex: 0 })
    delta("item/reasoning/textDelta", "why", { delta: "in full", contentIndex: 0 })
    codex.item("completed", {
      type: "reasoning",
      id: "why",
      summary: ["one", "two"],
      content: ["in full"]
    })
    delta("item/agentMessage/delta", "reply", { delta: said.slice(0, cut) })
    delta("item/agentMessage/delta", "reply", { delta: said.slice(cut, -4) })
    codex.item("completed", { type: "agentMessage", id: "reply", text: said })
    codex.item("completed", { type: "agentMessage", id: "unstreamed", text: " and more" })
    codex.complete()
    const events = yield* untilEnd(session)
    assert.strictEqual(
      text(events, "agent_message_chunk"),
      "see sessions/[session].jsonl, done and more"
    )
    assert.strictEqual(text(events, "agent_thought_chunk"), "one\n\ntwo")
    assert.ok(!JSON.stringify(events.slice(2)).includes(thread))
  })
)

running("shows a command with its output, also what Codex did not stream", (codex, session) =>
  Effect.gen(function* () {
    const done = { ...command, status: "completed", exitCode: 0 }
    codex.item("started", command)
    codex.notify("item/commandExecution/outputDelta", { itemId: "call", delta: "hi " })
    codex.item("completed", { ...done, aggregatedOutput: `hi ${thread}\n` })
    codex.item("started", { ...command, id: "second" })
    codex.notify("item/commandExecution/outputDelta", { itemId: "second", delta: "late\n" })
    codex.item("completed", { ...done, id: "second", aggregatedOutput: "early\nlate\n" })
    codex.complete()
    const all = updates(yield* untilEnd(session))
    partialDeepStrictEqual(all.slice(0, 4), [
      {
        toolCallId: "call",
        kind: "execute",
        title: "echo hi",
        rawInput: { command: "/bin/zsh -lc 'echo hi'" },
        status: "in_progress"
      },
      { sessionUpdate: "tool_call_content_chunk", content: { content: { text: "hi " } } },
      { sessionUpdate: "tool_call_content_chunk", content: { content: { text: "[session]\n" } } },
      { toolCallId: "call", status: "completed", rawOutput: { exitCode: 0 } }
    ])
    // Replaces the piece that was streamed.
    partialDeepStrictEqual(all.at(-1), {
      toolCallId: "second",
      content: [{ content: { text: "early\nlate\n" } }]
    })
  })
)

running("a command that outlives its turn is stopped with it, and says so", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", command)
    codex.complete()
    const events = yield* untilEnd(session)
    assert.strictEqual(codex.sent("thread/backgroundTerminals/clean").length, 1)
    partialDeepStrictEqual(updates(events).slice(1), [
      {
        content: {
          content: { text: "\n[Stopped, because it was still running when the turn ended.]\n" }
        }
      },
      { toolCallId: "call", status: "cancelled" }
    ])
    partialDeepStrictEqual(events.at(-1), { stopReason: "end_turn" })
  })
)

running("maps file changes, MCP tools, searches, plans and usage", (codex, session) =>
  Effect.gen(function* () {
    const changes = [
      { path: "/repo/a", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "/repo/new", kind: { type: "add" }, diff: "x\n" },
      { path: "/repo/old", kind: { type: "delete" }, diff: "y" },
      {
        path: "/repo/from",
        kind: { type: "update", move_path: "/repo/to" },
        diff: "@@ -1 +1 @@\n-c\n+d\n\n\nMoved to: /repo/to"
      }
    ]
    const patch = { type: "fileChange", id: "patch", changes }
    codex.item("started", { ...patch, status: "inProgress" })
    codex.item("completed", { ...patch, status: "completed" })
    const tool = { type: "mcpToolCall", id: "mcp", server: "s", tool: "t", arguments: { q: 1 } }
    codex.item("completed", {
      ...tool,
      status: "completed",
      result: { content: [{ type: "text", text: "found" }, { type: "image" }] }
    })
    codex.item("completed", {
      type: "webSearch",
      id: "web",
      query: "",
      action: { type: "search", query: "effect" }
    })
    codex.notify("turn/plan/updated", {
      plan: [
        { step: "a", status: "completed" },
        { step: "b", status: "inProgress" }
      ]
    })
    codex.notify("thread/tokenUsage/updated", {
      tokenUsage: { last: { totalTokens: 12 }, modelContextWindow: 100 }
    })
    codex.complete()
    const all = updates(yield* untilEnd(session))
    const diff = all.find((u) => u.sessionUpdate === "tool_call_content_chunk")
    partialDeepStrictEqual(diff, {
      content: {
        type: "diff",
        changes: [
          { path: "/repo/a", operation: "modify" },
          { path: "/repo/new", operation: "add" },
          { path: "/repo/old", operation: "delete" },
          { path: "/repo/to", oldPath: "/repo/from", operation: "move" }
        ],
        patch: {
          format: "git_patch",
          text:
            "diff --git /repo/a /repo/a\n--- /repo/a\n+++ /repo/a\n@@ -1 +1 @@\n-a\n+b\n" +
            "diff --git /repo/new /repo/new\nnew file mode 100644\n--- /dev/null\n+++ /repo/new\n@@ -0,0 +1,1 @@\n+x\n" +
            "diff --git /repo/old /repo/old\ndeleted file mode 100644\n--- /repo/old\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-y\n\\ No newline at end of file\n" +
            "diff --git /repo/from /repo/to\nrename from /repo/from\nrename to /repo/to\n--- /repo/from\n+++ /repo/to\n@@ -1 +1 @@\n-c\n+d\n"
        }
      }
    })
    partialDeepStrictEqual(all.slice(-5), [
      { name: "mcp__s__t", rawInput: { q: 1 }, rawOutput: "found", status: "completed" },
      { content: { content: { text: "found" } } },
      { name: "web_search", kind: "search", title: "effect", status: "completed" },
      { plan: { entries: [{ content: "a" }, { content: "b", status: "in_progress" }] } },
      { sessionUpdate: "usage_update", used: 12, size: 100 }
    ])
  })
)

running("puts a command to the user, each request under an id of its own", (codex, session) =>
  Effect.gen(function* () {
    const params = { itemId: "call", command: "/bin/zsh -lc 'git push'", reason: "Why" }
    for (const id of [1, 2]) codex.ask(id, "item/commandExecution/requestApproval", params)
    codex.complete()
    const asked = (yield* untilEnd(session)).filter((e) => e.type === "permission_requested")
    partialDeepStrictEqual(asked[0], {
      title: "Run git push?",
      description:
        'Codex says: "Why"\nIf you allow it, it can run outside Codex\'s sandbox. ' +
        "So can this repository's git hooks, which it starts.",
      subject: { toolCall: { toolCallId: "call", title: "git push", status: "paused" } },
      options: [{ kind: "reject_once" }, { kind: "allow_once" }, { kind: "allow_always" }]
    })
    // A withdrawal names only the tool call, so open requests never share one.
    assert.deepStrictEqual(
      asked.map((e) => e.subject.toolCall.toolCallId),
      ["call", "call/2"]
    )
  })
)

running("keeps the spaces of a command in its title, on one line", (codex, session) =>
  Effect.gen(function* () {
    const shellCommand = "/bin/zsh -lc 'touch \"/repo/a  b\"\necho done'"
    codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: shellCommand })
    codex.complete()
    const [asked] = (yield* untilEnd(session)).filter((e) => e.type === "permission_requested")
    assert.strictEqual(asked?.title, 'Run touch "/repo/a  b" echo done?')
  })
)

test("answers a request once, as the user decided", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    for (const [index, [optionId, decision]] of [
      ["allow_once", "accept"],
      ["allow_always", "acceptForSession"],
      ["reject_once", "decline"],
      ["something else", "decline"],
      [undefined, "decline"]
    ].entries()) {
      yield* session.startTurn(turn)
      const id = 100 + index
      codex.ask(id, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
      yield* Stream.runForEachWhile(
        session.events,
        Effect.fnUntraced(function* (event) {
          if (event.type !== "permission_requested") return true
          yield* event.answer(
            optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }
          )
          yield* event.answer({ outcome: "selected", optionId: "allow_once" })
          return false
        })
      )
      codex.notify("serverRequest/resolved", { requestId: id })
      codex.complete()
      const rest = yield* untilEnd(session)
      assert.ok(!rest.some((e) => e.type === "permission_withdrawn"))
      partialDeepStrictEqual(yield* codex.answer(id), [{ result: { decision } }])
      assert.strictEqual((yield* codex.answer(id)).length, 1)
    }
  }))

running("shows the change that a file approval is about, and needs to know it", (codex, session) =>
  Effect.gen(function* () {
    const method = "item/fileChange/requestApproval"
    codex.ask(1, method, { itemId: "unseen" })
    const empty = { type: "fileChange", id: "empty", status: "inProgress", changes: [] }
    codex.item("started", empty)
    codex.ask(3, method, { itemId: "empty" })
    codex.item("started", {
      type: "fileChange",
      id: "patch",
      status: "inProgress",
      changes: [{ path: "/repo/new", kind: { type: "add" }, diff: "x\n" }]
    })
    codex.ask(2, method, { itemId: "patch", reason: null, grantRoot: "/etc" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    partialDeepStrictEqual(yield* codex.answer(3), [{ result: { decision: "decline" } }])
    codex.notify("serverRequest/resolved", { requestId: 2 })
    codex.complete()
    partialDeepStrictEqual((yield* untilEnd(session)).slice(4), [
      {
        type: "permission_requested",
        title: "Edit /repo/new?",
        description: "Codex wants to write in /etc.",
        subject: { toolCall: { content: [{ type: "diff", changes: [{ path: "/repo/new" }] }] } }
      },
      { type: "permission_withdrawn", toolCallId: "patch" },
      { type: "update" },
      { type: "update" },
      { type: "turn_ended" }
    ])
  })
)

running("answers Codex questions once, with the original ids and labels", (codex, session) =>
  Effect.gen(function* () {
    const first = {
      id: thread,
      header: "One",
      question: "Which?",
      isOther: true,
      isSecret: false,
      options: [
        { label: thread, description: "First" },
        { label: "Second", description: "" }
      ]
    }
    const method = "item/tool/requestUserInput"
    codex.ask(42, method, {
      itemId: "batch",
      isBlocking: false,
      questions: [first, { ...first, id: "custom", isOther: true, options: null, question: "Why?" }]
    })
    const event = (yield* session.events.pipe(
      Stream.takeUntil((e) => e.type === "question_requested"),
      Stream.runCollect
    )).at(-1)
    assert.ok(event?.type === "question_requested")
    assert.ok(!JSON.stringify(event).includes(thread))
    assert.deepStrictEqual(event.questions, [
      {
        header: "One",
        question: "Which?",
        multiSelect: false,
        allowOther: true,
        options: [
          { label: "[session]", description: "First" },
          { label: "Second", description: "" }
        ]
      },
      { header: "One", question: "Why?", multiSelect: false, allowOther: true, options: [] }
    ])
    yield* event.answer({
      outcome: "answered",
      answers: [{ selected: [0] }, { selected: [], other: "My reason" }]
    })
    yield* event.answer({ outcome: "cancelled" })
    assert.deepStrictEqual(yield* codex.answer(42), [
      {
        id: 42,
        result: { answers: { [thread]: { answers: [thread] }, custom: { answers: ["My reason"] } } }
      }
    ])
    codex.notify("serverRequest/resolved", { requestId: 42 })
    codex.ask(43, method, { itemId: "again", questions: [first] })
    codex.notify("serverRequest/resolved", { requestId: 43 })
    codex.ask(44, method, { itemId: "secret", questions: [{ ...first, isSecret: true }] })
    codex.ask(45, method, { itemId: "duplicate", questions: [first, first] })
    codex.ask(46, method, { itemId: "foreign", questions: [first] }, "another")
    for (const id of [44, 45, 46])
      assert.deepStrictEqual(yield* codex.answer(id), [{ id, result: { answers: {} } }])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(
      events.map((e) => e.type),
      ["question_requested", "question_withdrawn", "update", "update", "turn_ended"]
    )
    assert.deepStrictEqual(
      updates(events).flatMap((u) => (u.sessionUpdate === "notice" ? [u.title] : [])),
      [
        "Codex asked for a secret, which Kunkodo declined: answers are kept in the transcript",
        "Codex asked questions that Kunkodo cannot show"
      ]
    )
    const [withdrawn] = events
    assert.ok(withdrawn?.type === "question_requested")
    yield* withdrawn.answer({ outcome: "answered", answers: [{ selected: [1] }] })
    assert.ok(!codex.received.some((m) => m.id === 43))
  })
)

running("never treats a fallback MCP approval as an agent question", (codex, session) =>
  Effect.gen(function* () {
    codex.ask(1, "item/tool/requestUserInput", {
      itemId: "tool",
      isBlocking: true,
      questions: [
        {
          id: "mcp_tool_call_approval_tool",
          header: "Approval",
          question: "Run?",
          isOther: false,
          isSecret: false,
          options: [
            { label: "Allow", description: "Allow this call" },
            { label: "Cancel", description: "" }
          ]
        }
      ]
    })
    assert.deepStrictEqual(yield* codex.answer(1), [{ id: 1, result: { answers: {} } }])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.ok(!events.some((e) => e.type === "question_requested"))
    assert.deepStrictEqual(
      updates(events).flatMap((u) => (u.sessionUpdate === "notice" ? [u.title] : [])),
      ["Codex asked for an approval or an install as a question, which Kunkodo declined"]
    )
  })
)

running("turns down everything it cannot show, and hangs on nothing", (codex, session) =>
  Effect.gen(function* () {
    codex.ask(1, "item/permissions/requestApproval", { permissions: { network: true } })
    codex.ask(2, "mcpServer/elicitation/request", { serverName: "s", message: "Name?" })
    codex.ask(3, "item/tool/requestUserInput", { questions: [] })
    codex.ask(4, "item/tool/call", {})
    codex.ask(5, "future/request", {})
    const approval = { itemId: "call", command: "ls" }
    codex.ask(6, "item/commandExecution/requestApproval", { ...approval, kind: "future" })
    // Another thread's, such as a subagent's.
    codex.ask(7, "item/commandExecution/requestApproval", approval, "another")
    const answers = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7], (id) => codex.answer(id))
    partialDeepStrictEqual(answers.flat(), [
      { result: { permissions: {}, scope: "turn" } },
      { result: { action: "decline" } },
      { result: { answers: {} } },
      { result: { success: false } },
      { error: { code: -32601 } },
      { result: { decision: "decline" } },
      { result: { decision: "decline" } }
    ])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.ok(!events.some((e) => e.type === "permission_requested"))
    assert.strictEqual(updates(events).filter((u) => u.sessionUpdate === "notice").length, 4)
  })
)

test("declines a request that comes when no turn runs", (codex, driver) =>
  Effect.gen(function* () {
    yield* driver.open(openOptions)
    codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
  }))

running("survives noise: broken lines, split characters, unknown types", (codex, session) =>
  Effect.gen(function* () {
    codex.raw('not json\n\n[]\n{}\n{"id":999,"result":{}}\n')
    codex.notify("future/notification", { anything: 1 })
    codex.item("completed", { type: "future", id: "x" })
    codex.item("completed", { type: "agentMessage", id: "broken" })
    const line = JSON.stringify({
      method: "item/agentMessage/delta",
      params: { threadId: thread, itemId: "reply", delta: "é" },
      future: true
    })
    const bytes = new TextEncoder().encode(line + "\r\n")
    const middle = bytes.indexOf(0xc3) + 1
    codex.output.enqueue(bytes.slice(0, middle))
    codex.output.enqueue(bytes.slice(middle))
    codex.complete()
    const events = yield* untilEnd(session)
    assert.strictEqual(text(events, "agent_message_chunk"), "é")
    assert.strictEqual(updates(events).length, 1)
  })
)

running("other threads' and other turns' ends do not end this turn", (codex, session) =>
  Effect.gen(function* () {
    const ended = { turn: { id: "turn-1", status: "completed" } }
    codex.notify("turn/completed", ended, "another")
    codex.complete("completed", undefined, "turn-0")
    codex.item("completed", { type: "agentMessage", id: "reply", text: "mine" })
    codex.complete()
    codex.complete()
    partialDeepStrictEqual((yield* untilEnd(session)).slice(2), [
      { update: { content: { text: "mine" } } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
    yield* session.startTurn(turn)
    codex.complete()
    assert.deepStrictEqual(yield* untilEnd(session), [
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  })
)

test("a question can be withdrawn before turn/start replies", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => {
      codex.ask(2, "item/tool/requestUserInput", {
        turnId: "new",
        itemId: "batch",
        questions: [
          {
            id: "color",
            question: "Which color?",
            header: "Color",
            options: null,
            isOther: true,
            isSecret: false
          }
        ]
      })
      codex.print({ method: "serverRequest/resolved", params: { threadId: thread, requestId: 2 } })
      return { result: { turn: { id: "new" } } }
    }
    yield* session.startTurn(turn)
    codex.complete("completed", undefined, "new")
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(
      events.filter((e) => e.type.startsWith("question")).map((e) => e.type),
      ["question_requested", "question_withdrawn"]
    )
    assert.ok(!codex.received.some((m) => m.method === undefined && m.id === 2))
  }))

test("a turn can end before Codex has said which one it is", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => {
      codex.complete("completed", undefined, "another")
      codex.complete("failed", { message: "quick", codexErrorInfo: "badRequest" }, "turn-1")
      return { result: { turn: { id: "turn-1" } } }
    }
    yield* session.startTurn(turn)
    partialDeepStrictEqual((yield* untilEnd(session)).at(-1), {
      error: { message: "Codex's model provider did not accept the request." }
    })
  }))

test("reports why a turn failed", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    for (const [codexErrorInfo, expected] of [
      [
        "usageLimitExceeded",
        {
          stopReason: "error",
          error: { code: 1, message: "Codex has reached its usage limit." }
        }
      ],
      [
        { httpConnectionFailed: { httpStatusCode: 503 } },
        {
          error: {
            code: 503,
            message: "Codex could not reach its model provider, or lost the connection."
          }
        }
      ],
      [
        { responseStreamConnectionFailed: { httpStatusCode: 429 } },
        { error: { code: 429, message: "Codex has reached its usage limit." } }
      ],
      [{ httpConnectionFailed: { httpStatusCode: null } }, { error: { code: 1 } }],
      [
        "a kind from a newer version",
        { stopReason: "error", error: { code: 1, message: "Codex failed to complete the turn." } }
      ],
      [null, { stopReason: "error" }],
      ["contextWindowExceeded", { stopReason: "max_tokens" }],
      ["cyberPolicy", { stopReason: "refusal" }]
    ] as const) {
      yield* session.startTurn(turn)
      codex.complete("failed", { message: `why ${thread}`, codexErrorInfo })
      partialDeepStrictEqual((yield* untilEnd(session)).at(-1), expected)
    }
  }))

test("a turn that Codex does not accept never started", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const accept = codex.replies["turn/start"]
    codex.replies["turn/start"] = () => ({ error: { code: -32600, message: `bad ${thread}` } })
    const error = yield* Effect.flip(session.startTurn(turn))
    assert.strictEqual(error.message, "Codex did not accept the prompt.")
    if (accept) codex.replies["turn/start"] = accept
    yield* session.startTurn(turn)
    codex.complete()
    const ends = (yield* untilEnd(session)).filter((e) => e.type === "turn_ended")
    assert.strictEqual(ends.length, 1)
  }))

running("an interrupt cancels once, whatever ends the turn", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", command)
    codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
    yield* settle
    codex.replies["turn/interrupt"] = () => {
      // It had just ended by itself.
      codex.complete("completed")
      codex.complete("interrupted")
      return { error: { code: -32600, message: "no active turn to interrupt" } }
    }
    const asked = yield* Stream.runHead(
      Stream.filter(session.events, (e) => e.type === "permission_requested")
    )
    yield* Effect.all([session.interrupt, session.interrupt], { concurrency: 2 }).pipe(
      Effect.forkChild({ startImmediately: true })
    )
    partialDeepStrictEqual(yield* untilEnd(session), [
      { type: "permission_withdrawn", toolCallId: "call" },
      { update: { toolCallId: "call", status: "cancelled" } },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
    assert.strictEqual(codex.sent("turn/interrupt").length, 1)
    // An approval that comes too late changes nothing.
    if (asked._tag === "Some" && asked.value.type === "permission_requested")
      yield* asked.value.answer({ outcome: "selected", optionId: "allow_once" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    yield* session.interrupt
    assert.strictEqual(codex.sent("turn/interrupt").length, 1)
  })
)

test("an interrupt waits for the turn's id, and tries again until it lands", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => undefined
    const starting = yield* Effect.forkChild(session.startTurn(turn), { startImmediately: true })
    yield* settle
    const stopping = yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    yield* settle
    assert.deepStrictEqual(codex.sent("turn/interrupt"), [])
    let refusals = 2
    codex.replies["turn/interrupt"] = () => {
      if (refusals-- > 0) return { error: { code: -32600, message: "no active turn" } }
      codex.complete("interrupted", undefined, "late")
      return { result: {} }
    }
    const request = codex.received.find((m) => m.method === "turn/start")
    codex.print({ id: request?.id, result: { turn: { id: "late" } } })
    yield* Fiber.join(starting)
    for (let i = 0; i < 4; i++) {
      yield* settle
      yield* TestClock.adjust("50 millis")
    }
    yield* Fiber.join(stopping)
    assert.deepStrictEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
    assert.deepStrictEqual(codex.sent("turn/interrupt").at(-1), {
      threadId: thread,
      turnId: "late"
    })
  }))

running("an interrupt that is given up goes on, and ends nothing else", (codex, session) =>
  Effect.gen(function* () {
    codex.replies["turn/interrupt"] = () => undefined
    const stopping = yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    yield* settle
    yield* Fiber.interrupt(stopping)
    codex.complete("interrupted")
    assert.deepStrictEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
    const last = codex.received.find((m) => m.method === "turn/interrupt")
    codex.print({ id: last?.id, result: {} })
    yield* settle
    yield* session.startTurn(turn)
    codex.complete()
    partialDeepStrictEqual((yield* untilEnd(session)).at(-1), { stopReason: "end_turn" })
    assert.deepStrictEqual(codex.calls, ["start /codex /repo"])
  })
)

running("a Codex that does not stop ends the turn and fails the stream", (codex, session) =>
  Effect.gen(function* () {
    mcpStartup(codex, "ready")
    codex.replies["turn/interrupt"] = () => undefined
    const stopping = yield* Effect.forkChild(Effect.flip(session.interrupt), {
      startImmediately: true
    })
    yield* settle
    yield* TestClock.adjust("15 seconds")
    assert.strictEqual((yield* Fiber.join(stopping))._tag, "AgentError")
    const { events } = yield* untilFailure(session)
    assert.deepStrictEqual(events.slice(2), [
      { type: "retired" },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
  })
)

running("an exit ends the turn with an error and fails the stream", (codex, session) =>
  Effect.gen(function* () {
    codex.raw('{"method":"turn/compl')
    codex.output.close()
    const { events, error } = yield* untilFailure(session)
    assert.strictEqual(error.message, "Codex exited unexpectedly.")
    // First, so that no waiting prompt goes to a process that is gone.
    partialDeepStrictEqual(events.slice(2), [
      { type: "retired" },
      { type: "turn_ended", stopReason: "error" }
    ])
    assert.strictEqual((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
    assert.strictEqual(
      (yield* Effect.flip(session.setConfig({ mode: "workspace" })))._tag,
      "AgentError"
    )
  })
)

test("an exit while idle fails the stream without inventing a turn", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.output.error(new Error("raw process detail"))
    const { events, error } = yield* untilFailure(session)
    assert.ok(!error.message.includes("raw"))
    assert.deepStrictEqual(
      events.map((e) => e.type),
      ["config_changed", "retired"]
    )
  }))

test("stops reading when nobody takes its events", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    const flood = (count: number) => {
      for (let i = 0; i < count; i++)
        codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "." })
    }
    flood(6000)
    codex.ask(1, "future/request", {})
    yield* settle
    // Not even looked at, until there is room again.
    assert.ok(!codex.received.some((m) => m.id === 1 && m.error))
    const reading = yield* Effect.forkChild(untilEnd(session), { startImmediately: true })
    codex.complete()
    for (let i = 0; i < 4; i++) {
      yield* TestClock.adjust("20 millis")
      yield* settle
    }
    assert.strictEqual(text(yield* Fiber.join(reading), "agent_message_chunk").length, 6000)
    yield* codex.answer(1)
  }))

test("closing finishes although Codex takes nothing any more", (codex, driver) =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* driver.open(openOptions)
        yield* session.startTurn(turn)
        codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
        yield* settle
        codex.stuck = true
        yield* Effect.forkChild(session.interrupt, { startImmediately: true })
        yield* settle
      })
    )
    assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
  }))

// --- What the review of the first version found ---

/** Opens a session, starts a turn and takes what came before it. */
const asked = (events: ReadonlyArray<DriverEvent>) =>
  events.filter((e) => e.type === "permission_requested")
const notices = (events: ReadonlyArray<DriverEvent>) =>
  updates(events).flatMap((u) => (u.sessionUpdate === "notice" ? [u] : []))
const done = { ...command, status: "completed", exitCode: 0, aggregatedOutput: "" }

running("a cancelled turn ends once its command is really gone", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", command)
    codex.replies["thread/backgroundTerminals/clean"] = () => ({ result: {} })
    yield* settle
    yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    const events: DriverEvent[] = []
    yield* Effect.forkChild(
      Stream.runForEach(session.events, (e) => Effect.sync(() => events.push(e))),
      { startImmediately: true }
    )
    yield* settle
    assert.deepStrictEqual(codex.sent("thread/backgroundTerminals/clean"), [{ threadId: thread }])
    yield* TestClock.adjust("1 second")
    yield* settle
    assert.ok(!events.some((e) => e.type === "turn_ended"))
    codex.item("completed", { ...command, status: "failed", exitCode: -1 })
    yield* settle
    yield* TestClock.adjust("1 second")
    yield* settle
    partialDeepStrictEqual(events.slice(-2), [
      { update: { toolCallId: "call", status: "cancelled" } },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
    assert.deepStrictEqual(codex.calls, ["start /codex /repo"])
  })
)

for (const [name, clean] of [
  ["is refused", () => ({ error: { code: -32600, message: "no" } })],
  ["gets no answer", () => undefined],
  ["does not end the command", () => ({ result: {} })]
] as const)
  running(`ends the process when the clean-up after a turn ${name}`, (codex, session) =>
    Effect.gen(function* () {
      codex.replies["thread/backgroundTerminals/clean"] = clean
      codex.item("started", command)
      codex.complete()
      const reading = yield* Effect.forkChild(
        untilFailure(session).pipe(Effect.map((r) => ({ ...r, calls: [...codex.calls] }))),
        { startImmediately: true }
      )
      yield* settle
      yield* TestClock.adjust("10 seconds")
      const { events, calls } = yield* Fiber.join(reading)
      assert.strictEqual(events.filter((e) => e.type === "turn_ended").length, 1)
      partialDeepStrictEqual(updates(events).slice(-2), [
        {
          content: {
            content: { text: "\n[Stopped, because it was still running when the turn ended.]\n" }
          }
        },
        { toolCallId: "call", status: "cancelled" }
      ])
      assert.strictEqual(calls.at(-1), "end")
    })
  )

test("a refused turn does not count as having set its config", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
    yield* session.setConfig({ mode: "workspace", model: "other" })
    const accept = codex.replies["turn/start"]
    codex.replies["turn/start"] = () => ({ error: { code: -32600, message: "too long" } })
    yield* Effect.flip(session.startTurn(turn))
    if (accept) codex.replies["turn/start"] = accept
    yield* session.startTurn(turn)
    const sent = { model: "other", sandboxPolicy: { type: "workspaceWrite" } }
    partialDeepStrictEqual(codex.sent("turn/start"), [sent, sent])
  }))

test("ends the process when it is not known whether a turn started", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => undefined
    const starting = yield* Effect.forkChild(Effect.flip(session.startTurn(turn)))
    yield* settle
    yield* TestClock.adjust("15 seconds")
    assert.strictEqual((yield* Fiber.join(starting))._tag, "AgentError")
    assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
    assert.strictEqual((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
    yield* untilFailure(session)
  }))

const secrets = "sk-proj-abcd***wxyz user me@example.com (account acct_123)"
test("no text of an error reaches a client, only its kind", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const messages = new Set<string>()
    for (const codexErrorInfo of [
      "unauthorized",
      "usageLimitExceeded",
      { responseStreamDisconnected: { httpStatusCode: 502 } },
      "badRequest",
      "other",
      "contextWindowExceeded",
      "cyberPolicy"
    ]) {
      yield* session.startTurn(turn)
      codex.notify("warning", { message: secrets })
      codex.complete("failed", { message: secrets, codexErrorInfo })
      const events = yield* untilEnd(session)
      assert.ok(!/sk-|example|acct/.test(JSON.stringify(events)), JSON.stringify(events))
      const end = events.at(-1)
      if (end?.type === "turn_ended" && end.stopReason === "error") messages.add(end.error.message)
    }
    assert.strictEqual(messages.size, 5)
    codex.replies["turn/start"] = () => ({ error: { code: -32600, message: secrets } })
    const refused = yield* Effect.flip(session.startTurn(turn))
    assert.ok(!/sk-|example|acct/.test(refused.message))
  }))

test("a mode that allows less retires the process after its turn", (codex, driver) =>
  Effect.gen(function* () {
    const changes = allModes.flatMap((from) =>
      allModes.map((to) => [from, to, retiring(from, to)] as const)
    )
    // Looser ones need none, also where the automatic reviewer comes in.
    assert.deepStrictEqual(
      changes.filter(([from, , retires]) => from === "workspace" && !retires).map(([, to]) => to),
      ["workspace", "auto", "full-access"]
    )
    for (const [from, to, retires] of changes) {
      const session = yield* driver.open({ ...openOptions, config: { mode: from } })
      yield* session.startTurn(turn)
      const taken = yield* session.setConfig({ mode: to })
      assert.strictEqual(taken.mode, to)
      // It says so once, however often the config changes.
      yield* session.setConfig({ mode: to, model: "other" })
      codex.item("completed", { type: "agentMessage", id: "reply", text: "still here" })
      codex.complete()
      const events = yield* untilEnd(session)
      assert.strictEqual(text(events, "agent_message_chunk"), "still here")
      assert.strictEqual(retirements(events), retires ? 1 : 0, `${from} to ${to}`)
      const turns = codex.sent("turn/start").length
      if (retires) {
        assert.strictEqual((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
        // The rest goes on as before.
        assert.strictEqual((yield* session.setConfig({ mode: from })).mode, from)
        yield* Effect.flip(session.startTurn(turn))
        assert.strictEqual(codex.sent("turn/start").length, turns)
      } else {
        yield* session.startTurn(turn)
        assert.strictEqual(codex.sent("turn/start").length, turns + 1)
      }
    }
    // Never a process of its own making.
    assert.deepStrictEqual(new Set(codex.calls), new Set(["start /codex /repo"]))
    assert.strictEqual(codex.calls.length, allModes.length ** 2)
  }))

test("retires a process that a turn has loosened, also when Codex refused that turn", (codex, driver) =>
  Effect.gen(function* () {
    const accept = codex.replies["turn/start"]
    for (const refused of [false, true]) {
      const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
      yield* session.setConfig({ mode: "workspace" })
      if (refused) {
        codex.replies["turn/start"] = () => ({ error: { code: -32600, message: "no" } })
        yield* Effect.flip(session.startTurn(turn))
        if (accept) codex.replies["turn/start"] = accept
      } else {
        yield* session.startTurn(turn)
        codex.complete()
        yield* untilEnd(session)
      }
      yield* session.setConfig({ mode: "read-only" })
      assert.match((yield* Effect.flip(session.startTurn(turn))).message, /new process/)
    }
  }))

test("a turn on its way keeps the mode that it was given", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const inject = codex.replies["thread/inject_items"]
    codex.replies["thread/inject_items"] = () => undefined
    const starting = yield* Effect.forkChild(session.startTurn({ ...turn, context: "notice" }), {
      startImmediately: true
    })
    yield* settle
    yield* session.setConfig({ mode: "read-only" })
    const request = codex.received.find((m) => m.method === "thread/inject_items")
    codex.print({ id: request?.id, ...inject?.({}) })
    yield* Fiber.join(starting)
    partialDeepStrictEqual(codex.sent("turn/start"), [{ approvalPolicy: "on-request" }])
    assert.ok(!("sandboxPolicy" in (codex.sent("turn/start")[0] ?? {})))
    codex.complete()
    assert.strictEqual(retirements(yield* untilEnd(session)), 1)
  }))

test("a turn on its way does not undo a stricter mode of Codex's own", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const inject = codex.replies["thread/inject_items"]
    codex.replies["thread/inject_items"] = () => undefined
    const starting = yield* Effect.forkChild(session.startTurn({ ...turn, context: "notice" }), {
      startImmediately: true
    })
    yield* settle
    const says = (more: object) =>
      codex.notify("thread/settings/updated", { ...report(more), turnId: undefined })
    says({ sandboxPolicy: { type: "readOnly" } })
    yield* settle
    const request = codex.received.find((m) => m.method === "thread/inject_items")
    codex.print({ id: request?.id, ...inject?.({}) })
    yield* Fiber.join(starting)
    assert.ok(!("sandboxPolicy" in (codex.sent("turn/start")[0] ?? {})))
    says({})
    assert.match((yield* untilFailure(session)).error.message, /mode/)
  }))

const threadIds = (events: ReadonlyArray<DriverEvent>) =>
  events.flatMap((e) => (e.type === "native_session_id" ? [e.nativeSessionId] : []))

test("announces the thread whenever it is not the one it was given", (codex, driver) =>
  Effect.gen(function* () {
    const same = yield* driver.open(resume)
    yield* same.startTurn(turn)
    codex.complete()
    assert.deepStrictEqual(threadIds(yield* untilEnd(same)), [])
    const moved = yield* driver.open({ ...resume, nativeSessionId: "another-thread" })
    yield* moved.startTurn(turn)
    codex.complete()
    assert.deepStrictEqual(threadIds(yield* untilEnd(moved)), [thread])
  }))

running("what belongs to another turn is not shown as this one", (codex, session) =>
  Effect.gen(function* () {
    const old = { turnId: "turn-0" }
    codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "theirs", ...old })
    codex.notify("item/completed", { item: { ...done, id: "other" }, ...old })
    codex.ask(1, "item/commandExecution/requestApproval", {
      itemId: "call",
      command: "ls",
      ...old
    })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(updates(events), [])
    assert.deepStrictEqual(asked(events), [])
  })
)

test("what a turn says before Codex has named it is kept, in order", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => {
      codex.turns = 1
      codex.notify("item/agentMessage/delta", { itemId: "other", delta: "no", turnId: "turn-0" })
      codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "a" })
      codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
      codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "b" })
      return { result: { turn: { id: "turn-1" } } }
    }
    yield* session.startTurn(turn)
    yield* settle
    codex.complete()
    const events = yield* untilEnd(session)
    assert.strictEqual(text(events, "agent_message_chunk"), "ab")
    assert.strictEqual(asked(events).length, 1)
  }))

const report = (more: object) => ({
  threadSettings: {
    model: "default-model",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandboxPolicy: { type: "workspaceWrite" },
    ...more
  }
})
for (const [what, more] of [
  ["another reviewer", { approvalsReviewer: "auto_review" }],
  ["no sandbox", { sandboxPolicy: { type: "dangerFullAccess" } }],
  ["another policy", { approvalPolicy: "untrusted" }]
] as const)
  running(`${what} ends the session, also while a config change waits`, (codex, session) =>
    Effect.gen(function* () {
      yield* session.setConfig({ mode: "workspace" })
      codex.notify("thread/settings/updated", report(more))
      const { events } = yield* untilFailure(session)
      partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
      assert.strictEqual(codex.calls.at(-1), "end")
    })
  )

test("never takes over a looser mode than the session's", (codex, driver) =>
  Effect.gen(function* () {
    const config = { mode: "read-only" }
    codex.replies["thread/start"] = (params) => opened({ ...params, sandbox: "workspace-write" })
    assert.strictEqual(
      (yield* Effect.flip(driver.open({ ...openOptions, config })))._tag,
      "AgentError"
    )
    codex.replies["thread/start"] = (params) => opened({ ...params, approvalPolicy: "on-request" })
    const strict = { ...openOptions, config: { mode: "workspace-never-ask" } }
    assert.strictEqual((yield* Effect.flip(driver.open(strict)))._tag, "AgentError")
    codex.replies["thread/start"] = opened
    const session = yield* driver.open({ ...openOptions, config })
    yield* session.startTurn(turn)
    codex.notify("thread/settings/updated", report({}))
    yield* untilFailure(session)
  }))

running(
  "a stricter mode of Codex's own is the new limit, and retires the process",
  (codex, session) =>
    Effect.gen(function* () {
      const readOnly = report({ sandboxPolicy: { type: "readOnly" } })
      // A change of the model waits, and has nothing to do with it.
      yield* session.setConfig({ mode: "workspace", model: "other" })
      codex.notify("thread/settings/updated", readOnly)
      codex.notify("thread/settings/updated", readOnly)
      codex.complete()
      const events = yield* untilEnd(session)
      assert.deepStrictEqual(events.filter((e) => e.type === "config_changed").at(-1), {
        type: "config_changed",
        config: { mode: "read-only", model: "other" }
      })
      // What the user allowed for the session was allowed in the other mode.
      assert.strictEqual(retirements(events), 1)
      codex.notify("thread/settings/updated", report({}))
      const { error } = yield* untilFailure(session)
      assert.match(error.message, /mode/)
      assert.strictEqual(codex.calls.at(-1), "end")
    })
)

running("reports its own config changes too", (codex, session) =>
  Effect.gen(function* () {
    const kept = yield* session.setConfig({ mode: "read-only", model: "other" })
    yield* session.setConfig(kept)
    codex.complete()
    const changes = (yield* untilEnd(session)).filter((e) => e.type === "config_changed")
    assert.deepStrictEqual(changes.slice(1), [{ type: "config_changed", config: kept }])
  })
)

const nextTurnNotices = (events: ReadonlyArray<DriverEvent>) =>
  notices(events).filter((n) => n.title.includes("next turn")).length
test("says that a running turn keeps the config it has", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
    yield* session.setConfig({ mode: "workspace" })
    yield* session.startTurn(turn)
    const kept = yield* session.setConfig({ mode: "workspace" })
    codex.complete()
    assert.strictEqual(nextTurnNotices(yield* untilEnd(session)), 0)

    yield* session.startTurn(turn)
    yield* session.setConfig({ mode: "read-only" })
    yield* session.setConfig({ mode: "read-only" })
    // Back to what the turn runs with: there is nothing to say.
    yield* session.setConfig(kept)
    codex.complete()
    assert.strictEqual(nextTurnNotices(yield* untilEnd(session)), 1)
  }))

running("what was held back is sent when the turn is cut off", (codex, session) =>
  Effect.gen(function* () {
    codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "The total is 201" })
    codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "0" })
    codex.notify("item/reasoning/summaryTextDelta", { itemId: "why", delta: "x0", summaryIndex: 0 })
    // So long a start of the id can be nothing else.
    codex.notify("item/agentMessage/delta", { itemId: "cut", delta: `|${thread.slice(0, 30)}` })
    codex.complete("interrupted")
    const events = yield* untilEnd(session)
    const of = (id: string) =>
      text(
        events.filter((e) => JSON.stringify(e).includes(`"messageId":"${id}"`)),
        "agent_message_chunk"
      )
    assert.strictEqual(of("reply"), "The total is 2010")
    assert.strictEqual(of("cut"), "|[session]")
    assert.strictEqual(text(events, "agent_thought_chunk"), "x0")
  })
)

running("what was held back stays with its text, and in its place", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", command)
    codex.notify("item/commandExecution/outputDelta", { itemId: "call", delta: "10" })
    // A shortened copy.
    codex.item("completed", { ...done, aggregatedOutput: "1" })
    for (const [summaryIndex, delta] of ["10", "20"].entries())
      codex.notify("item/reasoning/summaryTextDelta", { itemId: "why", delta, summaryIndex })
    codex.item("completed", { type: "reasoning", id: "why", summary: ["10", "20"], content: [] })
    // A whole text that itself breaks off in the id.
    const cut = `see ${thread.slice(0, 20)}`
    codex.notify("item/agentMessage/delta", { itemId: "reply", delta: cut })
    codex.item("completed", { type: "agentMessage", id: "reply", text: cut })
    codex.item("completed", { type: "agentMessage", id: "unstreamed", text: cut })
    codex.complete()
    const events = yield* untilEnd(session)
    const output = updates(events).flatMap((u) =>
      u.sessionUpdate === "tool_call_content_chunk" && u.content.type === "content"
        ? [u.content.content.type === "text" ? u.content.content.text : ""]
        : []
    )
    assert.strictEqual(output.join(""), "10")
    assert.strictEqual(text(events, "agent_thought_chunk"), "10\n\n20")
    assert.strictEqual(text(events, "agent_message_chunk"), "see [session]see [session]")
  })
)

running("never replaces output by a shortened copy", (codex, session) =>
  Effect.gen(function* () {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}\n`).join("")
    const short = lines.slice(0, 300) + "…shortened…" + lines.slice(-300)
    const delta = (itemId: string, value: string) =>
      codex.notify("item/commandExecution/outputDelta", { itemId, delta: value })
    for (const id of ["call", "late"]) codex.item("started", { ...command, id })
    delta("call", lines + "0")
    codex.item("completed", { ...done, aggregatedOutput: short })
    delta("late", lines)
    codex.item("completed", { ...done, id: "late", aggregatedOutput: "early\n" + short })
    codex.complete()
    const all = updates(yield* untilEnd(session))
    const shown = (id: string) => {
      let output = ""
      for (const u of all) {
        if (u.sessionUpdate === "tool_call_content_chunk" && u.toolCallId === id)
          output += JSON.parse(JSON.stringify(u.content)).content.text
        if (u.sessionUpdate === "tool_call_update" && u.toolCallId === id && u.content)
          output = JSON.parse(JSON.stringify(u.content))[0].content.text
      }
      return output
    }
    assert.strictEqual(shown("call"), lines + "0")
    assert.strictEqual(shown("late"), "early\n" + lines)
  })
)

const approval = {
  mode: "form",
  serverName: "files",
  message: "Allow?",
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    persist: ["session", "always"],
    tool_name: "rm",
    tool_params: { path: "a" }
  }
}
const tool = {
  type: "mcpToolCall",
  id: "mcp",
  server: "files",
  tool: "rm",
  status: "inProgress",
  arguments: { path: "a" }
}
running(
  "explains that a decision approval with missing source trust will be refused",
  (codex, session) =>
    Effect.gen(function* () {
      const input = {
        choice: "Follow the vendor",
        authority: "externally-informed",
        sourceTrust: " "
      }
      codex.item("started", {
        ...tool,
        server: "kunkodo",
        tool: "write_decision",
        arguments: input
      })
      codex.ask(51, "mcpServer/elicitation/request", {
        ...approval,
        serverName: "kunkodo",
        _meta: { ...approval._meta, tool_name: "write_decision", tool_params: input }
      })
      codex.complete()
      const [event] = asked(yield* untilEnd(session))
      assert.strictEqual(event?.title, "Record a decision in this session's workstream?")
      assert.include(
        event?.description ?? "",
        "The agent gave no source trust. The write will be refused."
      )
    })
)

test("an MCP tool is approved like any other call", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    for (const [index, [optionId, result]] of (
      [
        ["allow_once", { action: "accept", content: null, _meta: null }],
        ["allow_always", { action: "accept", content: null, _meta: { persist: "session" } }],
        ["reject_once", { action: "decline", content: null, _meta: null }],
        ["something else", { action: "decline", content: null, _meta: null }]
      ] as const
    ).entries()) {
      yield* session.startTurn(turn)
      codex.item("started", tool)
      codex.ask(50 + index, "mcpServer/elicitation/request", approval)
      const found = yield* Stream.runHead(
        Stream.filter(session.events, (e) => e.type === "permission_requested")
      )
      if (found._tag !== "Some" || found.value.type !== "permission_requested")
        return assert.fail("not asked")
      partialDeepStrictEqual(found.value, {
        title: "Let files run rm?",
        subject: { toolCall: { toolCallId: "mcp", rawInput: { path: "a" }, status: "paused" } },
        options: [{ kind: "reject_once" }, { kind: "allow_once" }, { kind: "allow_always" }]
      })
      yield* found.value.answer({ outcome: "selected", optionId })
      assert.deepStrictEqual((yield* codex.answer(50 + index))[0]?.result, result)
      codex.complete()
      yield* untilEnd(session)
    }
  }))

running("asks the engineer about a Kunkodo write in Kunkodo's own words", (codex, session) =>
  Effect.gen(function* () {
    const params = { workstreamId: "w", text: "Found the bug" }
    codex.item("started", { ...tool, server: "kunkodo", tool: "write_note", arguments: params })
    codex.ask(1, "mcpServer/elicitation/request", {
      ...approval,
      serverName: "kunkodo",
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "write_note", tool_params: params }
    })
    const found = yield* Stream.runHead(
      Stream.filter(session.events, (e) => e.type === "permission_requested")
    )
    if (found._tag !== "Some" || found.value.type !== "permission_requested")
      return assert.fail("not asked")
    assert.strictEqual(found.value.title, "Write a note in this session's workstream?")
    assert.match(found.value.description ?? "", /The agent wrote: Found the bug/)
    yield* found.value.answer({ outcome: "selected", optionId: "reject_once" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { action: "decline" } }])
    codex.complete()
    yield* untilEnd(session)
  })
)

running(
  "offers always for an MCP tool only where Codex keeps it for the session",
  (codex, session) =>
    Effect.gen(function* () {
      codex.item("started", tool)
      const meta = {
        codex_approval_kind: "mcp_tool_call",
        tool_name: "rm",
        tool_params: { path: "a" }
      }
      codex.ask(1, "mcpServer/elicitation/request", {
        ...approval,
        _meta: { ...meta, persist: "always" }
      })
      // Says it is an approval, but no such tool is running.
      codex.ask(2, "mcpServer/elicitation/request", {
        ...approval,
        _meta: { ...meta, tool_name: "other" }
      })
      partialDeepStrictEqual(yield* codex.answer(2), [{ result: { action: "decline" } }])
      codex.complete()
      const events = yield* untilEnd(session)
      assert.deepStrictEqual(
        asked(events).map((e) => e.options.map((o) => o.kind)),
        [["reject_once", "allow_once"]]
      )
      assert.strictEqual(notices(events).length, 1)
    })
)

running("declines what a person has to approve in Codex itself, with a notice", (codex, session) =>
  Effect.gen(function* () {
    const method = "item/commandExecution/requestApproval"
    codex.ask(1, method, { itemId: "a", command: "ls", kind: "humanCommand" })
    codex.ask(2, method, { itemId: "b", command: "ls", additionalPermissions: { network: {} } })
    for (const id of [1, 2])
      partialDeepStrictEqual(yield* codex.answer(id), [{ result: { decision: "decline" } }])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.strictEqual(notices(events).length, 2)
    assert.strictEqual(asked(events).length, 0)
  })
)

running("says that a hook answered only where one did, on the call it answered", (codex, session) =>
  Effect.gen(function* () {
    const hook = (id: string, status = "completed", eventName = "permissionRequest") =>
      codex.notify("hook/completed", {
        run: { id: `permission-request:0:/hooks.json:${id}`, eventName, status }
      })
    const run = (id: string, more: object = {}) => codex.item("completed", { ...done, id, ...more })
    const start = (id: string, more: object = {}) =>
      codex.item("started", { ...command, id, ...more })
    const method = "item/commandExecution/requestApproval"

    // Codex runs the hook before it reports the command.
    for (const id of ["allowed", "silent", "cached"]) hook(id)
    for (const id of ["blocked", "failed"]) hook(id, id)
    hook("other-event", "completed", "preToolUse")
    hook("declined")
    hook("again:retry")
    for (const id of ["blocked", "failed", "other-event", "again", "unrelated"]) {
      start(id)
      run(id)
    }
    start("declined")
    run("declined", { status: "declined", exitCode: null })
    // This one left it to the user, which Codex says only now.
    start("silent")
    codex.ask(1, method, { itemId: "silent", command: "ls" })
    run("silent")
    start("allowed")
    run("allowed")
    start("reviewed")
    hook("reviewed")
    codex.notify("item/autoApprovalReview/started", { targetItemId: "reviewed" })
    run("reviewed")
    codex.complete()
    const all = updates(yield* untilEnd(session))
    const claimed = all.flatMap((u, i) => {
      const next = all[i + 1]
      return u.sessionUpdate === "notice" && u.title.includes("hook")
        ? [
            [
              u.description,
              next?.sessionUpdate === "tool_call_update" ? next.toolCallId : "nothing"
            ]
          ]
        : []
    })
    assert.deepStrictEqual(claimed, [
      ["echo hi", "again"],
      ["echo hi", "allowed"]
    ])
  })
)

const fileEdit = (id: string, ...paths: string[]) => ({
  type: "fileChange",
  id,
  status: "inProgress",
  changes: paths.map((path) => ({ path, kind: { type: "add" }, diff: "x\n" }))
})

test("claims no hook where the user's own answer for the session may have done it", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const hook = (id: string) =>
      codex.notify("hook/completed", {
        run: {
          id: `permission-request:0:/h:${id}`,
          eventName: "permissionRequest",
          status: "completed"
        }
      })
    const allow = Effect.fnUntraced(function* (id: number, method: string, params: object) {
      codex.ask(id, method, params)
      const found = yield* Stream.runHead(
        Stream.filter(session.events, (e) => e.type === "permission_requested")
      )
      if (found._tag === "Some" && found.value.type === "permission_requested")
        yield* found.value.answer({ outcome: "selected", optionId: "allow_always" })
      yield* codex.answer(id)
    })
    yield* session.startTurn(turn)
    codex.item("started", command)
    yield* allow(1, "item/commandExecution/requestApproval", {
      itemId: "call",
      command: command.command
    })
    codex.item("started", fileEdit("edit", "/repo/a"))
    yield* allow(2, "item/fileChange/requestApproval", { itemId: "edit" })
    codex.complete()
    yield* untilEnd(session)

    yield* session.startTurn(turn)
    const other = { ...command, command: "/bin/zsh -lc 'echo other'" }
    for (const item of [
      { ...command, id: "same" },
      { ...other, id: "other" },
      fileEdit("same edit", "/repo/a"),
      fileEdit("more", "/repo/a", "/repo/b")
    ]) {
      hook(item.id)
      codex.item("started", item)
      codex.item("completed", { ...item, status: "completed" })
    }
    codex.complete()
    assert.strictEqual(notices(yield* untilEnd(session)).length, 2)
  }))

running("says that Codex's automatic reviewer decides instead of the user", (codex, session) =>
  Effect.gen(function* () {
    codex.notify("item/autoApprovalReview/started", {
      reviewId: "review",
      targetItemId: null,
      action: { type: "networkAccess", host: secrets }
    })
    codex.complete()
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(
      notices(events).map(({ severity, title }) => [severity, title]),
      [["warning", "Codex's automatic reviewer is deciding an approval instead of you"]]
    )
    assert.ok(!JSON.stringify(events).includes("sk-"))
  })
)

const review = (targetItemId: string | null, status: string, more: object = {}) => ({
  reviewId: "review",
  targetItemId,
  review: { status, riskLevel: null, rationale: null, ...more },
  action: { type: "networkAccess", host: "example.com" }
})
test("shows in `auto` what the reviewer refused, and not that it decides", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open({ ...openOptions, config: { mode: "auto" } })
    yield* session.startTurn(turn)
    // The turn keeps its reviewer, whatever comes after it.
    yield* session.setConfig({ mode: "read-only" })
    for (const [id, status, rationale] of [
      ["fine", "approved", "Harmless."],
      ["bad", "denied", `Sends ${thread} away.`],
      ["slow", "timedOut", null]
    ] as const) {
      codex.item("started", { ...command, id })
      codex.notify("item/autoApprovalReview/started", review(id, "inProgress"))
      codex.notify("item/autoApprovalReview/completed", review(id, status, { rationale }))
      const ran = status === "approved"
      codex.item("completed", {
        ...command,
        id,
        status: ran ? "completed" : "declined",
        exitCode: ran ? 0 : null
      })
    }
    // A review of a connection names no call.
    codex.notify("item/autoApprovalReview/started", review(null, "inProgress"))
    codex.notify("item/autoApprovalReview/completed", review(null, "approved"))
    codex.notify("item/autoApprovalReview/completed", review(null, "denied", { rationale: "No." }))
    codex.complete()
    const all = updates(yield* untilEnd(session))
    const output = (id: string) =>
      all.flatMap((u) =>
        u.sessionUpdate === "tool_call_content_chunk" && u.toolCallId === id
          ? [JSON.parse(JSON.stringify(u.content)).content.text]
          : []
      )
    assert.deepStrictEqual(output("fine"), [])
    assert.deepStrictEqual(output("bad"), [
      `Codex's automatic reviewer refused this.\nIt says: "Sends [session] away."`
    ])
    assert.deepStrictEqual(output("slow"), [
      "Codex's automatic reviewer came to no decision, so this was not allowed."
    ])
    const status = all.flatMap((u) =>
      u.sessionUpdate === "tool_call_update" && u.status !== "in_progress" ? [u.status] : []
    )
    assert.deepStrictEqual(status, ["completed", "cancelled", "cancelled"])
    const told = notices(all.map((update) => ({ type: "update", update })))
    assert.deepStrictEqual(told.map(({ title, description }) => [title, description]).slice(1), [
      [
        "Codex was not allowed to connect to example.com",
        `Codex's automatic reviewer refused this.\nIt says: "No."`
      ]
    ])
    assert.match(told[0]?.title ?? "", /next turn/)
  }))

running("says whose words they are, what always covers, and that hooks run too", (codex, session) =>
  Effect.gen(function* () {
    const method = "item/commandExecution/requestApproval"
    codex.ask(1, method, { itemId: "a", command: "git commit -m x", reason: "Safe." })
    codex.ask(2, method, { itemId: "b", command: "ls" })
    codex.ask(3, method, {
      itemId: "c",
      reason: "Fetch",
      networkApprovalContext: { host: "example.com", protocol: "https" }
    })
    codex.ask(4, method, { itemId: "d", command: "write_stdin y", kind: "writeStdin" })
    codex.item("started", {
      type: "fileChange",
      id: "edit",
      status: "inProgress",
      changes: [{ path: "/repo/a", kind: { type: "add" }, diff: `${thread}\n` }]
    })
    codex.ask(5, "item/fileChange/requestApproval", { itemId: "edit", reason: thread })
    codex.complete()
    const events = yield* untilEnd(session)
    const [commit, plain, network, typed, edit] = asked(events)
    assert.match(commit?.description ?? "", /^Codex says: "Safe\."\n.*sandbox.*hooks/s)
    assert.ok(!/hooks/.test(plain?.description ?? ""))
    partialDeepStrictEqual(network, {
      title: "Connect to example.com?",
      subject: { toolCall: { kind: "fetch", title: "https example.com" } }
    })
    const always = (e: typeof commit | undefined) =>
      e?.options.find((o) => o.kind === "allow_always")?.name
    assert.strictEqual(always(commit), "Allow exactly this command for this session")
    assert.strictEqual(always(network), "Allow connections to example.com for this session")
    assert.strictEqual(always(edit), "Allow any later edit of /repo/a for this session")
    assert.strictEqual(always(typed), undefined)
    assert.strictEqual(typed?.title, "Type into a running command?")
    assert.ok(!JSON.stringify(events.slice(2)).includes(thread))
  })
)

running("an edit whose change is not known cannot be approved", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", {
      type: "fileChange",
      id: "edit",
      status: "inProgress",
      changes: [{ path: "/repo/a", kind: { type: "update", move_path: null }, diff: "Binary" }]
    })
    codex.ask(1, "item/fileChange/requestApproval", { itemId: "edit" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    codex.complete()
    assert.strictEqual(notices(yield* untilEnd(session)).length, 1)
  })
)

test("says that another Codex has the thread open", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["thread/resume"] = () => ({
      error: { code: -32603, message: `failed: thread ${thread} already has an active writer` }
    })
    const error = yield* Effect.flip(driver.open(resume))
    assert.strictEqual(error._tag, "AgentError")
    if (error._tag === "AgentError") assert.match(error.message, /another Codex/i)
  }))

test("an interrupt gets through although nobody takes events", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    for (let i = 0; i < 6000; i++)
      codex.notify("item/agentMessage/delta", { itemId: "reply", delta: "." })
    yield* settle
    const stopping = yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    for (let i = 0; i < 10; i++) {
      yield* settle
      yield* TestClock.adjust("1 second")
    }
    yield* Fiber.join(stopping)
    assert.deepStrictEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
  }))

test("turns off what outlives a turn or cannot be shown", (codex, driver) =>
  Effect.gen(function* () {
    yield* driver.open(openOptions)
    assert.deepStrictEqual(codex.sent("thread/start")[0]?.config, {
      "features.goals": false,
      "agents.enabled": false,
      "features.multi_agent_v2": false,
      "features.default_mode_request_user_input": true,
      "features.exec_permission_approvals": false,
      "features.request_permissions_tool": false,
      "shell_environment_policy.set.MARK": "mark-1",
      ...kunkodoConfig
    })
    partialDeepStrictEqual(codex.sent("initialize"), [{ capabilities: { experimentalApi: true } }])
  }))

test("runs a checker read-only, never asking, with its check approved", (codex, driver) =>
  Effect.gen(function* () {
    // Whatever mode its session names.
    const session = yield* driver.open({ ...openOptions, checker: true })
    assert.strictEqual(driver.checkerMode, "read-only-never-ask")
    const [params] = codex.sent("thread/start")
    partialDeepStrictEqual(params, {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "read-only"
    })
    partialDeepStrictEqual(params?.config, {
      ...sharedKunkodoConfig,
      "mcp_servers.kunkodo.tools.write_check.approval_mode": "approve",
      "features.default_mode_request_user_input": false
    })
    // Should Codex ask anyway, nobody is asked: the request is declined.
    yield* session.startTurn(turn)
    // Its new thread is told the same guidance as any other, which says what a
    // checker does instead of keeping the record.
    partialDeepStrictEqual(codex.sent("thread/inject_items"), [
      { items: [{ role: "developer", content: [{ text: kunkodoInstructions }] }] }
    ])
    codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.ok(!events.some((event) => event.type === "permission_requested"))
  }))

test("turns off the engineer's MCP servers, hooks and plugins for a checker", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["config/read"] = () => ({
      result: {
        config: {
          mcp_servers: { github: { url: "https://example.com" }, kunkodo: {} },
          plugins: { helper: { enabled: true } }
        },
        layers: null
      }
    })
    yield* driver.open({ ...openOptions, checker: true })
    partialDeepStrictEqual(codex.sent("thread/start")[0]?.config, {
      "mcp_servers.github.enabled": false,
      "mcp_servers.kunkodo.enabled": true,
      "features.hooks": false,
      "features.plugins": false
    })
    // A session that is no checker keeps them.
    yield* driver.open(openOptions)
    const ordinary = JSON.stringify(codex.sent("thread/start")[1]?.config)
    assert.notInclude(ordinary, "github")
    assert.notInclude(ordinary, "features.hooks")
    assert.notInclude(ordinary, "features.plugins")
    // And so does a resumed checker.
    yield* driver.open({ ...resume, checker: true })
    partialDeepStrictEqual(codex.sent("thread/resume")[0]?.config, {
      "features.hooks": false,
      "features.plugins": false
    })
    codex.replies["config/read"] = () => ({
      result: { config: { mcp_servers: { "a.b": {} } } }
    })
    const starts = codex.sent("thread/start").length
    const named = yield* Effect.flip(driver.open({ ...openOptions, checker: true }))
    assert.match(named.message, /MCP server named "a\.b"/)
    assert.strictEqual(codex.sent("thread/start").length, starts)
  }))

test("runs no checker where Codex has execpolicy rules, in any layer it reads", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["config/read"] = () => ({
      result: {
        config: {},
        layers: [
          { name: { type: "system", file: "/opt/codex/config.toml" }, disabledReason: null },
          {
            name: { type: "project", dotCodexFolder: "/elsewhere/.codex" },
            disabledReason: "untrusted"
          },
          { name: { type: "user", file: "/home/.codex/config.toml" }, disabledReason: null }
        ]
      }
    })
    yield* driver.open({ ...openOptions, checker: true })
    for (const folder of [
      "/home/.codex/rules",
      "/etc/codex/rules",
      "/opt/codex/rules",
      "/repo/.codex/rules",
      "/.codex/rules"
    ])
      assert.include(codex.rulesAsked, folder)
    // A layer that Codex does not use counts for nothing.
    assert.notInclude(codex.rulesAsked, "/elsewhere/.codex/rules")
    assert.ok(codex.sent("config/read").some((params) => params?.includeLayers === true))
    const starts = codex.sent("thread/start").length
    for (const folder of ["/opt/codex/rules", "/home/.codex/rules", "/repo/.codex/rules"]) {
      codex.rules = [folder]
      const refused = yield* Effect.flip(driver.open({ ...openOptions, checker: true }))
      assert.include(refused.message, `execpolicy rules in ${folder}`)
    }
    assert.strictEqual(codex.sent("thread/start").length, starts)
  }))

test("gives a resumed thread Kunkodo's MCP server too, as overrides of the thread alone", (codex, driver) =>
  Effect.gen(function* () {
    yield* driver.open(resume)
    partialDeepStrictEqual(codex.sent("thread/resume")[0]?.config, kunkodoConfig)
    // Not a key of the engineer's own `config.toml` is written: there is no
    // request that writes one.
    assert.deepStrictEqual(
      codex.received.filter(
        ({ method }) => method?.startsWith("config/") && method !== "config/read"
      ),
      []
    )
  }))

const mcpStartup = (codex: TestCodex, status: string, name = "kunkodo") =>
  codex.print({
    method: "mcpServer/startupStatus/updated",
    params: {
      threadId: null,
      name,
      environmentId: null,
      status,
      error: "secret",
      failureReason: status === "failed" ? "reauthenticationRequired" : null
    }
  })

const mcpWarnings = (events: ReadonlyArray<DriverEvent>) =>
  updates(events).filter(
    (update) =>
      update.sessionUpdate === "notice" &&
      update.title === "Kunkodo's tools are not available to Codex"
  )

for (const status of ["failed", "cancelled"]) {
  test(`warns once when Kunkodo's MCP startup is ${status}`, (codex, driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open(openOptions)
      mcpStartup(codex, "failed", "theirs")
      mcpStartup(codex, "starting")
      mcpStartup(codex, status)
      mcpStartup(codex, status)
      yield* session.startTurn(turn)
      codex.complete()
      const shown = updates(yield* untilEnd(session)).filter(
        (update) => update.sessionUpdate === "notice"
      )
      assert.deepStrictEqual(
        shown.map(({ title }) => title),
        ["Kunkodo's tools are not available to Codex"]
      )
      assert.notMatch(shown[0]?.description ?? "", /secret/)
    }))
}

for (const status of ["starting", "missing", "ready"]) {
  test(`checks a ${status} Kunkodo MCP startup after ten seconds`, (codex, driver) =>
    Effect.gen(function* () {
      const session = yield* driver.open(openOptions)
      if (status !== "missing") mcpStartup(codex, status)
      mcpStartup(codex, "ready", "theirs")
      yield* TestClock.adjust("9 seconds")
      yield* session.startTurn(turn)
      codex.complete()
      assert.strictEqual(mcpWarnings(yield* untilEnd(session)).length, 0)
      yield* TestClock.adjust("1 second")
      if (status !== "ready") mcpStartup(codex, "failed")
      yield* session.startTurn(turn)
      codex.complete()
      const warnings = mcpWarnings(yield* untilEnd(session))
      assert.strictEqual(warnings.length, status === "ready" ? 0 : 1)
      if (status !== "ready") assert.match(JSON.stringify(warnings[0]), /within 10 seconds/)
    }))
}

test("keeps a mode that the machine's sandbox list rules out", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["configRequirements/read"] = () => ({
      result: { requirements: { allowedSandboxModes: ["read-only"] } }
    })
    const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
    assert.strictEqual((yield* session.setConfig({ mode: "workspace" })).mode, "read-only")
  }))

test("an approval that arrives after a cancel is declined", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    codex.replies["turn/interrupt"] = () => undefined
    yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    yield* settle
    codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
    partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    codex.complete("interrupted")
    assert.strictEqual(asked(yield* untilEnd(session)).length, 0)
  }))

test("closing ends the process first, then the turn, and lets go of every caller", (codex, driver) =>
  Effect.gen(function* () {
    const seen: string[] = []
    codex.replies["turn/start"] = () => undefined
    yield* Effect.scoped(
      Effect.gen(function* () {
        const session = yield* driver.open(openOptions)
        yield* Effect.forkChild(Effect.exit(session.startTurn(turn)), { startImmediately: true })
        yield* Effect.forkChild(
          Stream.runForEach(session.events, (e) =>
            Effect.sync(() => seen.push(`${e.type} after ${codex.calls.at(-1)}`))
          ),
          { startImmediately: true }
        )
        yield* settle
      })
    )
    yield* settle
    assert.strictEqual(seen.at(-1), "turn_ended after end")
  }))

test("an answer kept from an earlier process or request answers nothing else", (codex, driver) =>
  Effect.gen(function* () {
    const method = "item/commandExecution/requestApproval"
    const askIn = Effect.fnUntraced(function* (session: DriverSession) {
      yield* session.startTurn(turn)
      codex.ask(1, method, { itemId: "call", command: "ls" })
      codex.complete()
      const [request] = asked(yield* untilEnd(session))
      return request ?? assert.fail("not asked")
    })
    const first = yield* driver.open(openOptions)
    const kept = yield* askIn(first)
    const second = yield* driver.open(openOptions)
    yield* second.startTurn(turn)
    // Both the id of the request and that of the call are the same again.
    codex.ask(1, method, { itemId: "call", command: "rm -r ." })
    yield* settle
    const answers = () => codex.received.filter((m) => m.method === undefined && m.id === 1).length
    const before = answers()
    yield* kept.answer({ outcome: "selected", optionId: "allow_once" })
    yield* settle
    assert.strictEqual(answers(), before)
    codex.complete()
    yield* untilEnd(second)

    // Nor a later request of the same process, should it use an id again.
    const again = yield* askIn(second)
    yield* second.startTurn(turn)
    codex.ask(1, method, { itemId: "call", command: "rm -r ." })
    yield* settle
    const open = answers()
    yield* again.answer({ outcome: "selected", optionId: "allow_once" })
    yield* settle
    assert.strictEqual(answers(), open)
  }))

test("settings that Codex reports around its answers count like any other", (codex, driver) =>
  Effect.gen(function* () {
    const wrong = { approvalsReviewer: "auto_review" }
    const readOnly = { sandboxPolicy: { type: "readOnly" } }
    // Codex names no turn with these.
    const says = (more: object) =>
      codex.notify("thread/settings/updated", { ...report(more), turnId: undefined })
    const accept = codex.replies["turn/start"]
    for (const [method, options] of [
      ["thread/start", openOptions],
      ["thread/resume", resume]
    ] as const) {
      // Before Codex has said which thread it is, or while it opens ours.
      codex.calls = []
      codex.replies[method] = (params) => {
        says(wrong)
        return opened(params)
      }
      const error = yield* Effect.flip(driver.open(options))
      assert.strictEqual(error._tag, "AgentError")
      if (error._tag === "AgentError") assert.match(error.message, /mode/)
      assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])

      codex.replies[method] = (params) => {
        says(readOnly)
        return opened({ ...params, sandbox: "read-only" })
      }
      const strict = yield* driver.open(options)
      yield* strict.setConfig({ mode: "read-only", model: "other" })
      yield* strict.startTurn(turn)
      codex.complete()
      const events = yield* untilEnd(strict)
      assert.deepStrictEqual(
        events.flatMap((e) => (e.type === "config_changed" ? [e.config] : [])),
        ["default-model", "other"].map((model) => ({ mode: "read-only", model }))
      )
      // It has been in no other mode, so it can go on.
      assert.strictEqual(retirements(events), 0)
    }
    codex.replies["thread/start"] = opened

    // Around the answer to a turn, where Codex changes the mode.
    for (const when of ["before", "after"]) {
      const session = yield* driver.open({ ...openOptions, config: { mode: "read-only" } })
      yield* session.setConfig({ mode: "workspace" })
      codex.replies["turn/start"] = (params) => {
        if (when === "before") says({ model: "rerouted" })
        return accept?.(params)
      }
      yield* session.startTurn(turn)
      if (when === "after") says({ model: "rerouted" })
      codex.complete()
      const events = yield* untilEnd(session)
      assert.deepStrictEqual(events.filter((e) => e.type === "config_changed").at(-1), {
        type: "config_changed",
        config: { mode: "workspace", model: "rerouted" }
      })
      codex.replies["turn/start"] = () => {
        says(wrong)
        return undefined
      }
      assert.strictEqual((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
      assert.match((yield* untilFailure(session)).error.message, /mode/)
    }
  }))

running("a report about the old config does not undo a change that waits", (codex, session) =>
  Effect.gen(function* () {
    const kept = yield* session.setConfig({ mode: "read-only" })
    codex.notify("thread/settings/updated", report({}))
    codex.complete()
    const changes = (yield* untilEnd(session)).filter((e) => e.type === "config_changed")
    assert.deepStrictEqual(changes.at(-1), { type: "config_changed", config: kept })
  })
)

test("a Codex that dies while its turn is being ended takes no other turn", (codex, driver) =>
  Effect.gen(function* () {
    for (const how of ["dies", "loosens its settings"])
      for (const gone of ["after the clean-up", "before the clean-up"]) {
        const which = `${how}, its command ended ${gone}`
        const session = yield* driver.open(openOptions)
        yield* session.startTurn(turn)
        const seen: string[] = []
        const reading = yield* Effect.forkChild(
          Effect.flip(
            Stream.runForEach(session.events, (e) => Effect.sync(() => seen.push(e.type)))
          ),
          { startImmediately: true }
        )
        codex.item("started", command)
        const ended = () =>
          codex.item("completed", { ...command, status: "completed", exitCode: 0 })
        codex.replies["thread/backgroundTerminals/clean"] = () => ({ result: {} })
        // Ending a process takes longer than noticing that the command has ended.
        codex.slowEnd = Effect.sleep("50 millis")
        if (gone === "before the clean-up") ended()
        codex.complete()
        yield* settle
        if (gone === "after the clean-up") ended()
        if (how === "dies") codex.output.close()
        else
          codex.notify(
            "thread/settings/updated",
            report({ sandboxPolicy: { type: "dangerFullAccess" } })
          )
        yield* settle
        yield* TestClock.adjust("20 millis")
        yield* settle
        // The manager knows while the process is still being ended. In the first
        // case, the turn ends only after that.
        assert.deepStrictEqual(
          seen.filter((type) => type === "retired" || type === "turn_ended"),
          gone === "after the clean-up" ? ["retired"] : ["turn_ended", "retired"],
          which
        )
        yield* TestClock.adjust("1 second")
        yield* Fiber.join(reading)
        assert.strictEqual(seen.filter((type) => type === "retired").length, 1, which)
        assert.strictEqual(seen.filter((type) => type === "turn_ended").length, 1, which)
        codex.slowEnd = Effect.void
      }
  }))

running("a turn that had ended keeps its end when Codex dies right after", (codex, session) =>
  Effect.gen(function* () {
    codex.replies["thread/backgroundTerminals/clean"] = () => undefined
    codex.complete()
    yield* settle
    codex.output.close()
    const { events } = yield* untilFailure(session)
    assert.deepStrictEqual(events.slice(2), [
      { type: "retired" },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
  })
)

test("a start that waits for an answer fails when Codex dies", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => undefined
    const starting = yield* Effect.forkChild(Effect.flip(session.startTurn(turn)), {
      startImmediately: true
    })
    yield* settle
    codex.output.close()
    assert.strictEqual((yield* Fiber.join(starting)).message, "Codex exited unexpectedly.")
  }))

test("closing while the process is being given up waits for its end too", (codex, driver) =>
  Effect.gen(function* () {
    const seen: string[] = []
    const start = codex.start
    const ended = Promise.withResolvers<void>()
    codex.start = (path, cwd) => {
      const process = start(path, cwd)
      return {
        ...process,
        end: Effect.andThen(
          Effect.promise(() => ended.promise),
          process.end
        )
      }
    }
    const outside = yield* Effect.scope
    const using = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* driver.open(openOptions)
          yield* session.startTurn(turn)
          yield* Stream.runForEach(session.events, (e) =>
            Effect.sync(() => seen.push(`${e.type} after ${codex.calls.at(-1)}`))
          ).pipe(Effect.exit, Effect.forkIn(outside, { startImmediately: true }))
          codex.notify("thread/settings/updated", report({ approvalsReviewer: "auto_review" }))
          yield* settle
        })
      )
    )
    yield* settle
    yield* settle
    yield* settle
    assert.ok(!seen.some((e) => e.startsWith("turn_ended")), seen.join())
    ended.resolve()
    yield* Fiber.join(using)
    yield* settle
    assert.strictEqual(seen.at(-1), "turn_ended after end")
    assert.deepStrictEqual(codex.calls, ["start /codex /repo", "end"])
  }))

running("adds only the missing beginning, also where lines repeat", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", command)
    codex.notify("item/commandExecution/outputDelta", { itemId: "call", delta: "a\n" })
    codex.item("completed", { ...done, aggregatedOutput: "xa\na\n" })
    codex.complete()
    partialDeepStrictEqual(updates(yield* untilEnd(session)).at(-1), {
      content: [{ content: { text: "xa\na\n" } }]
    })
  })
)

running("asks about the MCP call that the request is for, and shows that one", (codex, session) =>
  Effect.gen(function* () {
    const method = "mcpServer/elicitation/request"
    const call = (id: string, args: Schema.Json) =>
      codex.item("started", { ...tool, id, arguments: args })
    const ask = (id: number, args?: Schema.Json) =>
      codex.ask(id, method, { ...approval, _meta: { ...approval._meta, tool_params: args } })
    // Still running, after it was allowed or needed no approval.
    call("first", { path: "a", deep: { x: [1], y: 2 } })
    call("second", { path: "b" })
    ask(1, { path: "b" })
    ask(2, { deep: { y: 2, x: [1] }, path: "a" })
    // Already asked about, so this is none of Codex's approvals.
    ask(3, { path: "b" })
    // No such call.
    ask(4, { path: "c" })
    ask(5)
    // Two that look the same: nobody can tell which one is meant.
    call("twin 1", { path: "t" })
    call("twin 2", { path: "t" })
    ask(6, { path: "t" })
    call("plain", null)
    ask(7)
    for (const id of [3, 4, 5, 6])
      partialDeepStrictEqual(yield* codex.answer(id), [{ result: { action: "decline" } }])
    codex.complete()
    const events = yield* untilEnd(session)
    assert.deepStrictEqual(
      // As text, for the order: these are the request's own.
      asked(events).map(({ subject: { toolCall } }) => [
        toolCall.toolCallId,
        JSON.stringify(toolCall.rawInput)
      ]),
      [
        ["second", `{"path":"b"}`],
        ["first", `{"deep":{"y":2,"x":[1]},"path":"a"}`],
        ["plain", "null"]
      ]
    )
    assert.strictEqual(notices(events).length, 4)
  })
)

running("gives an MCP tool's answer, but not what Codex says went wrong", (codex, session) =>
  Effect.gen(function* () {
    const end = (id: string, more: object) =>
      codex.item("completed", { ...tool, id, status: "failed", ...more })
    end("broken", { error: { message: `tool call failed: ${secrets}` } })
    end("declined", { error: { message: "user rejected MCP tool call" } })
    end("answered", { result: { content: [{ type: "text", text: "No such file" }] } })
    codex.complete()
    const all = updates(yield* untilEnd(session))
    const outputs = all.flatMap((u) =>
      u.sessionUpdate === "tool_call_update" ? [[u.toolCallId, u.status, u.rawOutput]] : []
    )
    assert.deepStrictEqual(outputs, [
      ["broken", "failed", "Codex could not complete this call."],
      ["declined", "cancelled", "This call was not allowed."],
      ["answered", "failed", "No such file"]
    ])
    assert.ok(!/sk-|example|acct/.test(JSON.stringify(all)))
  })
)

running("an MCP call that was turned down is not a hook's doing", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", tool)
    codex.notify("hook/completed", {
      run: {
        id: "permission-request:0:/h:mcp",
        eventName: "permissionRequest",
        status: "completed"
      }
    })
    codex.ask(1, "mcpServer/elicitation/request", {
      ...approval,
      _meta: { ...approval._meta, tool_params: { path: "another" } }
    })
    yield* codex.answer(1)
    codex.item("completed", { ...tool, status: "failed", error: { message: "rejected" } })
    codex.complete()
    const titles = notices(yield* untilEnd(session)).map(({ title }) => title)
    assert.deepStrictEqual(titles, ["Kunkodo declined a request from the MCP server files"])
  })
)

// ── Turns apart

running("what is late of one turn's interrupt does nothing to the next", (codex, session) =>
  Effect.gen(function* () {
    codex.replies["turn/interrupt"] = () => undefined
    const stopping = yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    yield* settle
    codex.complete("interrupted")
    yield* untilEnd(session)
    // The turn is over, whether or not Codex ever answers.
    yield* settle
    assert.ok(stopping.pollUnsafe())
    yield* session.startTurn(turn)
    for (let i = 0; i < 20; i++) {
      yield* TestClock.adjust("1 second")
      yield* settle
    }
    codex.complete()
    partialDeepStrictEqual((yield* untilEnd(session)).at(-1), { stopReason: "end_turn" })
    assert.deepStrictEqual(codex.calls, ["start /codex /repo"])
  })
)

running("what is late of one turn's clean-up does nothing to the next", (codex, session) =>
  Effect.gen(function* () {
    const clean = codex.replies["thread/backgroundTerminals/clean"]
    codex.replies["thread/backgroundTerminals/clean"] = () => undefined
    codex.complete()
    yield* settle
    yield* TestClock.adjust("4 seconds")
    const request = codex.received.find((m) => m.method === "thread/backgroundTerminals/clean")
    codex.print({ id: request?.id, result: {} })
    yield* untilEnd(session)
    if (clean) codex.replies["thread/backgroundTerminals/clean"] = clean
    yield* session.startTurn(turn)
    codex.item("started", command)
    yield* settle
    yield* TestClock.adjust("10 seconds")
    codex.print({ id: request?.id, error: { code: 1, message: "late" } })
    yield* settle
    codex.complete()
    partialDeepStrictEqual((yield* untilEnd(session)).at(-1), { stopReason: "end_turn" })
    assert.deepStrictEqual(codex.calls, ["start /codex /repo"])
  })
)

test("says once that a project's settings are ignored, in fixed words", (codex, driver) =>
  Effect.gen(function* () {
    const initialize = codex.replies.initialize
    codex.replies.initialize = (params) => {
      for (const summary of [`disabled until the project is trusted ${secrets}`, secrets])
        codex.print({ method: "configWarning", params: { summary, details: secrets } })
      return initialize?.(params)
    }
    const turnsOf = (options: typeof openOptions) =>
      Effect.gen(function* () {
        const session = yield* driver.open(options)
        const events: DriverEvent[] = []
        for (let i = 0; i < 2; i++) {
          yield* session.startTurn(turn)
          codex.complete()
          events.push(...(yield* untilEnd(session)))
        }
        return notices(events)
      })
    const said = yield* turnsOf(openOptions)
    assert.strictEqual(said.length, 2)
    assert.match(said[0]?.title ?? "", /trust the project/)
    assert.ok(!/sk-|example|acct/.test(JSON.stringify(said)))
    assert.deepStrictEqual(yield* turnsOf(resume), [])
    // Nothing of a process that is replaced before the thread is kept: the next
    // one says it again.
    const replaced = yield* driver.open(openOptions)
    yield* replaced.setConfig({ mode: "read-only" })
    const events = yield* Stream.runCollect(
      Stream.takeUntil(replaced.events, (e) => e.type === "retired")
    )
    assert.deepStrictEqual(notices(events), [])
  }))
