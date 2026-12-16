import type { SDKUserMessage, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk"
import type { AgentModel, InvalidConfigOption } from "@kunkodo/protocol"
import { type Cause, Effect, Queue, Schema, Stream } from "effect"
import type { EventEmitter } from "node:events"
import { homedir } from "node:os"
import type { Readable, Writable } from "node:stream"
import { agentEnvironment } from "./AgentEnvironment.ts"
import { offeredModel } from "./AgentModels.ts"
import { startAgentProcess } from "./AgentProcess.ts"
import { claudeError, hookVariables, supported } from "./ClaudeCli.ts"
import type { ClaudeSdk } from "./ClaudeDriver.ts"

/** The part of a started CLI that the SDK is handed. */
interface CliProcess extends Pick<EventEmitter, "on" | "once" | "off"> {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
}

/** `startAgentProcess`, or a test's stand-in for it. */
export type StartCli = (
  ...args: Parameters<typeof startAgentProcess>
) => Pick<ReturnType<typeof startAgentProcess>, "end"> & { readonly child: CliProcess }

/**
 * The CLI's process as the SDK takes it. The SDK would kill the CLI some time
 * after closing the query: that is left to the scope, which checks what it
 * signals.
 */
export const asSpawned = (
  { child }: { readonly child: CliProcess },
  stdout: Readable = child.stdout
): SpawnedProcess => ({
  stdin: child.stdin,
  stdout,
  killed: false,
  get exitCode() {
    return child.exitCode
  },
  get signalCode() {
    return child.signalCode
  },
  kill: () => false,
  on: child.on.bind(child),
  once: child.once.bind(child),
  off: child.off.bind(child)
})

/**
 * The names that every Claude Code takes for a model, for when it cannot be
 * asked. `opusplan` is another, which Kunkodo refuses (decision 0019).
 */
export const fallbackModels: ReadonlyArray<AgentModel> = [
  { id: "sonnet", name: "Sonnet" },
  { id: "opus", name: "Opus" },
  { id: "haiku", name: "Haiku" }
]

// One entry of the handshake's `models`: the catalogue of the CLI's own picker.
// Decode only what is shown (`offeredModel`).
const Listed = Schema.Struct({
  value: Schema.NonEmptyString,
  displayName: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String)
})
const Handshake = Schema.Struct({ models: Schema.Array(Schema.Unknown) })

const notListed = () => claudeError("Claude Code did not say which models it offers.")

/**
 * Asks the installed Claude Code which models it offers: what its model picker
 * shows for this login and these settings. Only a running CLI knows, so one is
 * started, asked and ended. It gets no prompt, starts none of the engineer's
 * MCP servers and keeps no transcript. Their user settings do load: they can
 * choose the provider, and with it the models.
 *
 * The engineer's own hooks are turned off for it. Hooks from managed settings
 * are not: Claude Code runs those whatever a caller asks for. So, as for a
 * session, whatever has a hook's variable is left running when the CLI is ended:
 * a helper that such a hook starts can serve the engineer's other sessions.
 *
 * `accepts` fails for a model that a session's config would not take, and that
 * one is left out.
 */
export const listModels = (
  sdk: ClaudeSdk,
  accepts: (model: string) => Effect.Effect<void, InvalidConfigOption>,
  start: StartCli = startAgentProcess
) =>
  Effect.gen(function* () {
    const info = yield* sdk.status
    if (!info.found || !supported(info.version) || !info.loggedIn) {
      return yield* claudeError(
        "Claude Code cannot be asked for its models: it is not installed, too old or not logged in."
      )
    }
    const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>()
    let agentProcess: ReturnType<StartCli> | undefined
    let connection: { close(): void } | undefined
    // Acquire before invoking query: even a synchronous startup failure can
    // happen after the SDK has called our process spawner.
    yield* Effect.addFinalizer(() => {
      const askToExit = Effect.sync(() => {
        Queue.endUnsafe(prompts)
        connection?.close()
      })
      return (agentProcess ? agentProcess.end(askToExit) : askToExit).pipe(
        Effect.timeout("15 seconds"),
        Effect.catch(() => Effect.logWarning("Could not confirm that Claude Code has ended."))
      )
    })
    const q = yield* Effect.try({
      try: () =>
        sdk.query({
          prompt: Stream.toAsyncIterable(Stream.fromQueue(prompts)),
          options: {
            pathToClaudeCodeExecutable: info.path,
            cwd: homedir(),
            env: { ...agentEnvironment(), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
            permissionMode: "default",
            canUseTool: async () => ({ behavior: "deny", message: "No active turn." }),
            settingSources: ["user"],
            // With the CLI's arguments, so that the engineer's hooks are off
            // before the first of them would run. Managed ones stay on.
            settings: { disableAllHooks: true },
            settingsDelivery: "argv",
            strictMcpConfig: true,
            persistSession: false,
            spawnClaudeCodeProcess: (command) => {
              agentProcess = start(command, undefined, { keep: hookVariables })
              return asSpawned(agentProcess)
            }
          }
        }),
      catch: notListed
    })
    connection = q
    const ready = yield* Effect.tryPromise({
      try: () => q.initializationResult(),
      catch: notListed
    }).pipe(
      Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail(notListed()) })
    )
    const { models } = yield* Schema.decodeUnknownEffect(Handshake)(ready).pipe(
      Effect.mapError(notListed)
    )
    const offered: AgentModel[] = []
    for (const entry of models) {
      // An entry that cannot be read is passed over, and so is a model that a
      // session would refuse: the CLI lists the engineer's own setting too,
      // whatever it is.
      const model = yield* Schema.decodeUnknownEffect(Listed)(entry).pipe(
        Effect.tap(({ value }) => accepts(value)),
        Effect.catchTags({
          SchemaError: () => Effect.undefined,
          InvalidConfigOption: () => Effect.undefined
        })
      )
      if (model === undefined || offered.some(({ id }) => id === model.value)) continue
      offered.push(offeredModel({ id: model.value, ...model }))
    }
    return offered
  }).pipe(Effect.scoped)
