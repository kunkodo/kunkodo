import { assert, it } from "@effect/vitest"
import type { AgentStatus } from "@kunkodo/protocol"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { EventEmitter } from "node:events"
import { homedir } from "node:os"
import { PassThrough } from "node:stream"
import { setImmediate } from "node:timers/promises"
import { maxDescription } from "./AgentModels.ts"
import { ClaudeDriver, type ClaudeSdk } from "./ClaudeDriver.ts"
import { listModels as listWith, type StartCli } from "./ClaudeModels.ts"
import { partialDeepStrictEqual } from "../test/PartialDeepStrictEqual.ts"

const status = {
  found: true,
  version: "2.1.346",
  path: "/test/claude",
  requiredVersion: "2.1.326",
  loggedIn: true
} as const

/** A CLI that only says what it offers. */
class TestSdk implements ClaudeSdk {
  status = Effect.succeed<AgentStatus>(status)
  endLeftovers = () => Effect.void
  findTranscripts = () => Effect.succeed(0)
  options: Array<Parameters<ClaudeSdk["query"]>[0]["options"]> = []
  /** How many prompts each query was sent before its input ended. */
  prompts: number[] = []
  closed = 0
  initialize = async (): Promise<unknown> => ({ models: [] })
  query: ClaudeSdk["query"] = ({ prompt, options }) => {
    this.options.push(options)
    const read = async () => {
      let count = 0
      for await (const _ of prompt) count++
      this.prompts.push(count)
    }
    void read()
    return {
      [Symbol.asyncIterator]: () => (async function* () {})(),
      initializationResult: () => this.initialize(),
      interrupt: async () => undefined,
      setPermissionMode: async (mode) => ({ mode }),
      setModel: async () => {},
      mcpServerStatus: async () => [],
      close: () => {
        this.closed++
      }
    }
  }
}

function test(name: string, run: (sdk: TestSdk) => Effect.Effect<void, unknown, ClaudeDriver>) {
  it.effect(name, () => {
    const sdk = new TestSdk()
    return run(sdk).pipe(Effect.provide(ClaudeDriver.layerWith(sdk)))
  })
}

const listModels = Effect.flatMap(ClaudeDriver, (driver) => driver.listModels)

// A model of the engineer's own, at a cloud provider: its name has their
// account in it, and is what a session has to be given.
const arn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6"

test("lists what the CLI's own picker offers, without what a session would refuse", (sdk) =>
  Effect.gen(function* () {
    sdk.initialize = async () => ({
      account: { email: "me@example.com" },
      models: [
        { value: "default", displayName: "Default (recommended)", description: "Sonnet, mostly" },
        { value: "opus", displayName: "Opus", description: "", supportsEffort: true },
        { value: arn, displayName: arn, description: "Custom model. ".repeat(40) },
        { value: "opusplan", displayName: "Opus Plan Mode", description: "Opus plans" },
        { value: "OpusPlan[1m]", displayName: "Opus Plan Mode, 1M" },
        { value: "opus", displayName: "Opus, again" },
        { value: "-p", displayName: "An argument" },
        { displayName: "Nameless" },
        "sonnet",
        null
      ]
    })
    const [first, second, custom, ...others] = yield* listModels
    assert.deepStrictEqual(
      [first, second],
      [
        { id: "default", name: "Default (recommended)", description: "Sonnet, mostly" },
        { id: "opus", name: "Opus" }
      ]
    )
    // Whole, or it could not be chosen. Of what is said about it, only a line.
    assert.deepStrictEqual([custom?.id, custom?.name], [arn, arn])
    assert.ok((custom?.description?.length ?? 0) <= maxDescription)
    assert.ok(custom?.description?.startsWith("Custom model. Custom model."))
    assert.deepStrictEqual(others, [])
    // Nothing else that the CLI says of itself is passed on.
    assert.ok(!JSON.stringify([first, second, custom]).includes("example.com"))
  }))

test("asks a CLI that gets no prompt and runs nothing of the engineer's, and ends it", (sdk) =>
  Effect.gen(function* () {
    yield* listModels
    assert.strictEqual(sdk.options.length, 1)
    partialDeepStrictEqual(sdk.options[0], {
      pathToClaudeCodeExecutable: status.path,
      cwd: homedir(),
      permissionMode: "default",
      // Their settings can choose the provider, and with it the models.
      settingSources: ["user"],
      settings: { disableAllHooks: true },
      settingsDelivery: "argv",
      strictMcpConfig: true,
      persistSession: false
    })
    assert.ok(!("resume" in (sdk.options[0] ?? {})))
    const asked = yield* Effect.promise(async () =>
      sdk.options[0]?.canUseTool(
        "Bash",
        { command: "ls" },
        { toolUseID: "tool", requestId: "request", signal: new AbortController().signal }
      )
    )
    assert.strictEqual(asked?.behavior, "deny")
    yield* Effect.promise(() => setImmediate())
    assert.deepStrictEqual([sdk.closed, sdk.prompts], [1, [0]])
  }))

test("does not start a CLI that is missing, too old or logged out", (sdk) =>
  Effect.gen(function* () {
    for (const unusable of [
      { found: false, requiredVersion: "2.1.326", loggedIn: false },
      { ...status, version: "2.1.325" },
      { ...status, loggedIn: false }
    ] as const) {
      sdk.status = Effect.succeed<AgentStatus>(unusable)
      const error = yield* Effect.flip(listModels)
      assert.strictEqual(error._tag, "AgentError")
      assert.match(error.message, /cannot be asked for its models/)
    }
    assert.strictEqual(sdk.options.length, 0)
  }))

test("fails without the CLI's own words when it does not list them, and still ends it", (sdk) =>
  Effect.gen(function* () {
    const answers: ReadonlyArray<() => Promise<unknown>> = [
      async () => {
        throw new Error("me@example.com is not allowed")
      },
      async () => ({ account: { email: "me@example.com" } }),
      async () => ({ models: "all of them" }),
      async () => undefined
    ]
    for (const [index, answer] of answers.entries()) {
      sdk.initialize = answer
      const error = yield* Effect.flip(listModels)
      assert.strictEqual(error.message, "Claude Code did not say which models it offers.")
      assert.strictEqual(sdk.closed, index + 1)
    }

    // One that never answers.
    sdk.initialize = () => new Promise(() => {})
    const stuck = yield* listModels.pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("30 seconds")
    assert.strictEqual((yield* Fiber.join(stuck))._tag, "AgentError")
    assert.strictEqual(sdk.closed, answers.length + 1)

    sdk.query = () => {
      throw new Error("spawn failed")
    }
    assert.strictEqual((yield* Effect.flip(listModels))._tag, "AgentError")
  }))

test("ends the CLI when its caller goes away before it has answered", (sdk) =>
  Effect.gen(function* () {
    sdk.initialize = () => new Promise(() => {})
    const asking = yield* listModels.pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.promise(() => setImmediate())
    assert.deepStrictEqual([sdk.options.length, sdk.closed], [1, 0])

    yield* Fiber.interrupt(asking)
    yield* Effect.promise(() => setImmediate())
    assert.deepStrictEqual([sdk.closed, sdk.prompts], [1, [0]])
  }))

/** What `startAgentProcess` is given, and whether its process was ended. */
class TestProcesses {
  started: Array<Parameters<StartCli>> = []
  ended = 0
  start: StartCli = (...args) => {
    this.started.push(args)
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      exitCode: null,
      signalCode: null
    })
    return {
      child,
      end: (askToExit = Effect.void) =>
        Effect.andThen(
          askToExit,
          Effect.sync(() => {
            this.ended++
          })
        )
    }
  }
}

it.effect("starts the CLI so that a hook's helpers are left alone, and ends it itself", () =>
  Effect.gen(function* () {
    const sdk = new TestSdk()
    const processes = new TestProcesses()
    const query = sdk.query
    // As the SDK does: it has the process started for it, and talks to that.
    sdk.query = (params) => {
      const spawned = params.options.spawnClaudeCodeProcess?.({
        command: "/test/claude",
        args: ["--settings", "{}"],
        env: {},
        signal: new AbortController().signal
      })
      // Ending it is not the SDK's to do.
      assert.strictEqual(spawned?.kill("SIGKILL"), false)
      return query(params)
    }
    yield* listWith(sdk, () => Effect.void, processes.start)

    assert.strictEqual(processes.started.length, 1)
    const [command, sessionId, options] = processes.started[0] ?? []
    assert.strictEqual(command?.command, "/test/claude")
    // No session's mark: it is for no session.
    assert.strictEqual(sessionId, undefined)
    // Managed hooks run even here. What they start is the engineer's.
    assert.deepStrictEqual(options, { keep: ["CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT"] })
    assert.deepStrictEqual([processes.ended, sdk.closed], [1, 1])
  })
)
