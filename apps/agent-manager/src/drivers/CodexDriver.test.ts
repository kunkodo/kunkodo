import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { UserMessageId } from "@kunkodo/protocol"
import { Effect, Fiber, Schema, type Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { setImmediate } from "node:timers/promises"
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web"
import type { AgentDriver, DriverEvent, DriverSession, DriverTurn } from "../AgentDriver.ts"
import type { CodexCli } from "./CodexCli.ts"
import { CodexDriver } from "./CodexDriver.ts"

const thread = "01a277cc-3915-77a1-b903-47282f84a249"
const turn: DriverTurn = {
  messageId: UserMessageId.make("019bad50-1234-7000-8000-000000000000"),
  prompt: [
    { type: "text", text: "hello" },
    { type: "resource_link", name: "a", uri: "file:///a" }
  ]
}
const openOptions = { cwd: "/repo", config: { mode: "workspace" } }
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
    sandbox: { type: params.sandbox === "read-only" ? "readOnly" : "workspaceWrite" }
  }
})

/** A fake app-server: answers requests from `replies`, and prints what a test says. */
class TestCodex implements CodexCli {
  found: { path: string; version: string } | undefined = { path: "/codex", version: "0.177.4" }
  find = Effect.sync(() => this.found)
  readable = true
  threadsReadable = () => Effect.succeed(this.readable)
  received: Message[] = []
  calls: string[] = []
  turns = 0
  /** Takes no more input. */
  stuck = false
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
    "turn/interrupt": () => {
      this.complete("interrupted")
      return { result: {} }
    }
  }
  output!: ReadableStreamDefaultController<Uint8Array>
  start: CodexCli["start"] = (path, cwd) => {
    this.calls.push(`start ${path} ${cwd}`)
    const output = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.output = controller
      }
    })
    return {
      mark: { MARK: "mark-1" },
      output,
      end: Effect.sync(() => {
        this.calls.push("end")
      }),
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
  notify(method: string, params: object, threadId = thread) {
    this.print({ method, params: { threadId, ...params }, emittedAtMs: 1 })
  }
  complete(status = "completed", error?: object, id = `turn-${this.turns}`) {
    this.notify("turn/completed", { turn: { id, status, error: error ?? null, items: [] } })
  }
  item(stage: "started" | "completed", item: object) {
    this.notify(`item/${stage}`, { item, turnId: `turn-${this.turns}` })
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
        assert.partialDeepStrictEqual(params, {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: "workspace-write",
          config: { "agents.enabled": false, "shell_environment_policy.set.MARK": "mark-1" }
        })
        // With it, Codex would write the project into the engineer's settings.
        assert.ok(params && !("cwd" in params))
        yield* session.startTurn(turn)
        assert.partialDeepStrictEqual(codex.sent("turn/start"), [
          {
            threadId: thread,
            approvalsReviewer: "user",
            input: [{ text: "hello" }, { text: "a (file:///a)" }]
          }
        ])
        assert.deepEqual(codex.sent("thread/inject_items"), [])
        codex.complete()
        assert.deepEqual(yield* untilEnd(session), [
          { type: "config_changed", config: { mode: "workspace", model: "default-model" } },
          { type: "native_session_id", nativeSessionId: thread },
          { type: "turn_ended", stopReason: "end_turn" }
        ])
      })
    )
    assert.deepEqual(codex.calls, ["start /codex /repo", "end"])
  }))

test("checks presence, version and login before it starts a thread", (codex, driver) =>
  Effect.gen(function* () {
    codex.found = undefined
    assert.equal((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentCliMissing")
    codex.found = { path: "/codex", version: "0.177.3" }
    assert.equal((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentCliTooOld")
    assert.deepEqual(codex.calls, [])
    codex.found = { path: "/codex", version: "0.178.0" }
    codex.replies["account/read"] = () => ({ result: { account: null, requiresOpenaiAuth: true } })
    assert.equal((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentNotLoggedIn")
    // Ended at once, not only with the scope: the caller may open another.
    assert.deepEqual(codex.calls, ["start /codex /repo", "end"])
    assert.deepEqual(codex.sent("thread/start"), [])
  }))

test("the status has the plan and nothing else about the account", (codex, driver) =>
  Effect.gen(function* () {
    const info = { found: true, path: "/codex", version: "0.177.4", requiredVersion: "0.177.4" }
    assert.deepEqual(yield* driver.status, { ...info, loggedIn: true, plan: "plus" })
    assert.equal(codex.calls.at(-1), "end")
    // A model provider of one's own needs no OpenAI login.
    codex.replies["account/read"] = () => ({ result: { account: null, requiresOpenaiAuth: false } })
    assert.deepEqual(yield* driver.status, { ...info, loggedIn: true })
  }))

test("refuses to run when Codex keeps another reviewer, and reports another mode", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["thread/start"] = (params) =>
      opened({ ...params, approvalsReviewer: "auto_review" })
    const error = yield* Effect.flip(driver.open(openOptions))
    assert.equal(error._tag, "AgentError")
    codex.replies["thread/start"] = (params) => opened({ ...params, sandbox: "read-only" })
    const session = yield* driver.open(openOptions)
    yield* session.startTurn(turn)
    codex.complete()
    assert.deepEqual((yield* untilEnd(session))[0], {
      type: "config_changed",
      config: { mode: "read-only", model: "default-model" }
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
      assert.equal(error._tag, tag, message)
      assert.ok(!JSON.stringify(error).includes(thread))
      assert.deepEqual(codex.calls, ["start /codex /repo", "end"])
    }
    assert.equal(codex.sent("thread/start").length, 0)
    codex.replies["thread/resume"] = opened
    yield* driver.open(resume)
    assert.partialDeepStrictEqual(codex.sent("thread/resume").at(-1), {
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
    assert.equal((yield* Effect.flip(driver.open(openOptions)))._tag, "AgentError")
  }))

test("a Codex that hangs or is given up while opening is ended", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["thread/start"] = () => undefined
    const hanging = yield* Effect.forkChild(Effect.flip(driver.open(openOptions)))
    yield* settle
    yield* TestClock.adjust("60 seconds")
    assert.equal((yield* Fiber.join(hanging))._tag, "AgentError")
    assert.deepEqual(codex.calls, ["start /codex /repo", "end"])
    const opening = yield* Effect.forkChild(driver.open(openOptions))
    yield* settle
    yield* Fiber.interrupt(opening)
    assert.deepEqual(codex.calls.slice(2), ["start /codex /repo", "end"])
  }))

test("the manager's notice goes in as a developer message, before the prompt", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    yield* session.startTurn({ ...turn, context: "restarted" })
    assert.partialDeepStrictEqual(codex.sent("thread/inject_items"), [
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

test("config changes apply to the next turn, and what is kept is returned", (codex, driver) =>
  Effect.gen(function* () {
    codex.replies["configRequirements/read"] = () => ({
      result: { requirements: { allowedApprovalPolicies: ["on-request"] } }
    })
    const session = yield* driver.open(openOptions)
    assert.equal(
      (yield* Effect.flip(session.setConfig({ mode: "danger-full-access" })))._tag,
      "InvalidConfigOption"
    )
    const model = "default-model"
    assert.deepEqual(yield* session.setConfig({ mode: "read-only" }), { mode: "read-only", model })
    yield* session.startTurn(turn)
    codex.complete()
    yield* untilEnd(session)
    // The machine's managed settings rule this one out.
    assert.deepEqual(yield* session.setConfig({ mode: "workspace-never-ask" }), {
      mode: "read-only",
      model
    })
    assert.deepEqual(yield* session.setConfig({ mode: "workspace", model: "other" }), {
      mode: "workspace",
      model: "other"
    })
    yield* session.startTurn(turn)
    assert.partialDeepStrictEqual(codex.sent("turn/start"), [
      { sandboxPolicy: { type: "readOnly", networkAccess: false } },
      // With the engineer's own choice for the network.
      { model: "other", sandboxPolicy: { type: "workspaceWrite", networkAccess: true } }
    ])
  }))

test("offers no mode that runs without a sandbox", (_, driver) =>
  Effect.gen(function* () {
    for (const mode of ["danger-full-access", "never", "toString", ""])
      assert.equal((yield* Effect.flip(driver.validateConfig({ mode }))).configId, "mode")
    const error = yield* Effect.flip(driver.validateConfig({ mode: "workspace", model: " " }))
    assert.equal(error.configId, "model")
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
    assert.equal(error._tag, "AgentError")
    assert.partialDeepStrictEqual(events.at(-1), { type: "turn_ended", stopReason: "error" })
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
    assert.equal(text(events, "agent_message_chunk"), "see sessions/[session].jsonl, done and more")
    assert.equal(text(events, "agent_thought_chunk"), "one\n\ntwo")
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
    assert.partialDeepStrictEqual(all.slice(0, 4), [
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
    assert.partialDeepStrictEqual(all.at(-1), {
      toolCallId: "second",
      content: [{ content: { text: "early\nlate\n" } }]
    })
  })
)

running("a command that outlives its turn ends with it, and says nothing later", (codex, session) =>
  Effect.gen(function* () {
    codex.item("started", command)
    codex.complete()
    assert.partialDeepStrictEqual(updates(yield* untilEnd(session)).slice(1), [
      {
        content: { content: { text: "[Still running in the background when the turn ended.]\n" } }
      },
      { toolCallId: "call", status: "completed" }
    ])
    codex.item("completed", { ...command, status: "completed", aggregatedOutput: "late" })
    yield* session.startTurn(turn)
    codex.notify("item/commandExecution/outputDelta", { itemId: "call", delta: "late" })
    codex.complete()
    assert.deepEqual(updates(yield* untilEnd(session)), [])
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
    assert.partialDeepStrictEqual(diff, {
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
    assert.partialDeepStrictEqual(all.slice(-5), [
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
    assert.partialDeepStrictEqual(asked[0], {
      title: "Run git push?",
      description: "Why\nIf you allow it, it can run outside Codex's sandbox.",
      subject: { toolCall: { toolCallId: "call", title: "git push", status: "paused" } },
      options: [{ kind: "reject_once" }, { kind: "allow_once" }, { kind: "allow_always" }]
    })
    // A withdrawal names only the tool call, so open requests never share one.
    assert.deepEqual(
      asked.map((e) => e.subject.toolCall.toolCallId),
      ["call", "call/2"]
    )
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
      assert.partialDeepStrictEqual(yield* codex.answer(id), [{ result: { decision } }])
      assert.equal((yield* codex.answer(id)).length, 1)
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
    assert.partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    assert.partialDeepStrictEqual(yield* codex.answer(3), [{ result: { decision: "decline" } }])
    codex.notify("serverRequest/resolved", { requestId: 2 })
    codex.complete()
    assert.partialDeepStrictEqual((yield* untilEnd(session)).slice(4), [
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
    assert.partialDeepStrictEqual(answers.flat(), [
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
    assert.equal(updates(events).filter((u) => u.sessionUpdate === "notice").length, 3)
  })
)

test("declines a request that comes when no turn runs", (codex, driver) =>
  Effect.gen(function* () {
    yield* driver.open(openOptions)
    codex.ask(1, "item/commandExecution/requestApproval", { itemId: "call", command: "ls" })
    assert.partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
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
    assert.equal(text(events, "agent_message_chunk"), "é")
    assert.equal(updates(events).length, 1)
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
    assert.partialDeepStrictEqual((yield* untilEnd(session)).slice(2), [
      { update: { content: { text: "mine" } } },
      { type: "turn_ended", stopReason: "end_turn" }
    ])
    yield* session.startTurn(turn)
    codex.complete()
    assert.deepEqual(yield* untilEnd(session), [{ type: "turn_ended", stopReason: "end_turn" }])
  })
)

test("a turn can end before Codex has said which one it is", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.replies["turn/start"] = () => {
      codex.complete("completed", undefined, "another")
      codex.complete("failed", { message: "quick" }, "turn-1")
      return { result: { turn: { id: "turn-1" } } }
    }
    yield* session.startTurn(turn)
    assert.partialDeepStrictEqual((yield* untilEnd(session)).at(-1), {
      error: { message: "quick" }
    })
  }))

test("reports why a turn failed", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    for (const [codexErrorInfo, expected] of [
      ["usageLimitExceeded", { stopReason: "error", error: { code: 1, message: "why [session]" } }],
      [{ httpConnectionFailed: { httpStatusCode: 503 } }, { error: { code: 503 } }],
      [null, { stopReason: "error" }],
      ["contextWindowExceeded", { stopReason: "max_tokens" }],
      ["cyberPolicy", { stopReason: "refusal" }]
    ] as const) {
      yield* session.startTurn(turn)
      codex.complete("failed", { message: `why ${thread}`, codexErrorInfo })
      assert.partialDeepStrictEqual((yield* untilEnd(session)).at(-1), expected)
    }
  }))

test("a turn that Codex does not accept never started", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    const accept = codex.replies["turn/start"]
    codex.replies["turn/start"] = () => ({ error: { code: -32600, message: `bad ${thread}` } })
    const error = yield* Effect.flip(session.startTurn(turn))
    assert.equal(error.message, "Codex did not accept the turn: bad [session]")
    if (accept) codex.replies["turn/start"] = accept
    yield* session.startTurn(turn)
    codex.complete()
    const ends = (yield* untilEnd(session)).filter((e) => e.type === "turn_ended")
    assert.equal(ends.length, 1)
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
    assert.partialDeepStrictEqual(yield* untilEnd(session), [
      { type: "permission_withdrawn", toolCallId: "call" },
      { update: { toolCallId: "call", status: "cancelled" } },
      { type: "turn_ended", stopReason: "cancelled" }
    ])
    assert.equal(codex.sent("turn/interrupt").length, 1)
    // An approval that comes too late changes nothing.
    if (asked._tag === "Some" && asked.value.type === "permission_requested")
      yield* asked.value.answer({ outcome: "selected", optionId: "allow_once" })
    assert.partialDeepStrictEqual(yield* codex.answer(1), [{ result: { decision: "decline" } }])
    yield* session.interrupt
    assert.equal(codex.sent("turn/interrupt").length, 1)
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
    assert.deepEqual(codex.sent("turn/interrupt"), [])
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
    assert.deepEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
    assert.deepEqual(codex.sent("turn/interrupt").at(-1), { threadId: thread, turnId: "late" })
  }))

running("an interrupt that is given up goes on, and ends nothing else", (codex, session) =>
  Effect.gen(function* () {
    codex.replies["turn/interrupt"] = () => undefined
    const stopping = yield* Effect.forkChild(session.interrupt, { startImmediately: true })
    yield* settle
    yield* Fiber.interrupt(stopping)
    codex.complete("interrupted")
    assert.deepEqual((yield* untilEnd(session)).at(-1), {
      type: "turn_ended",
      stopReason: "cancelled"
    })
    const last = codex.received.find((m) => m.method === "turn/interrupt")
    codex.print({ id: last?.id, result: {} })
    yield* settle
    yield* session.startTurn(turn)
    codex.complete()
    assert.partialDeepStrictEqual((yield* untilEnd(session)).at(-1), { stopReason: "end_turn" })
    assert.deepEqual(codex.calls, ["start /codex /repo"])
  })
)

running("a Codex that does not stop ends the turn and fails the stream", (codex, session) =>
  Effect.gen(function* () {
    codex.replies["turn/interrupt"] = () => undefined
    const stopping = yield* Effect.forkChild(Effect.flip(session.interrupt), {
      startImmediately: true
    })
    yield* settle
    yield* TestClock.adjust("15 seconds")
    assert.equal((yield* Fiber.join(stopping))._tag, "AgentError")
    const { events } = yield* untilFailure(session)
    assert.deepEqual(events.slice(2), [{ type: "turn_ended", stopReason: "cancelled" }])
  })
)

running("an exit ends the turn with an error and fails the stream", (codex, session) =>
  Effect.gen(function* () {
    codex.raw('{"method":"turn/compl')
    codex.output.close()
    const { events, error } = yield* untilFailure(session)
    assert.equal(error.message, "Codex exited unexpectedly.")
    assert.partialDeepStrictEqual(events.slice(2), [{ type: "turn_ended", stopReason: "error" }])
    assert.equal((yield* Effect.flip(session.startTurn(turn)))._tag, "AgentError")
    assert.equal((yield* Effect.flip(session.setConfig({ mode: "workspace" })))._tag, "AgentError")
  })
)

test("an exit while idle fails the stream without inventing a turn", (codex, driver) =>
  Effect.gen(function* () {
    const session = yield* driver.open(openOptions)
    codex.output.error(new Error("raw process detail"))
    const { events, error } = yield* untilFailure(session)
    assert.ok(!error.message.includes("raw"))
    assert.deepEqual(
      events.map((e) => e.type),
      ["config_changed"]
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
    assert.equal(text(yield* Fiber.join(reading), "agent_message_chunk").length, 6000)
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
    assert.deepEqual(codex.calls, ["start /codex /repo", "end"])
  }))
