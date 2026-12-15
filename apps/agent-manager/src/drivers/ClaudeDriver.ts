import {
  query,
  type CanUseTool,
  type Options,
  type Query,
  type SDKUserMessage
} from "@anthropic-ai/claude-agent-sdk"
import {
  AgentCliMissing,
  AgentCliTooOld,
  AgentNotLoggedIn,
  InvalidConfigOption,
  type AgentError,
  type SessionConfig
} from "@kunkodo/protocol"
import { type Cause, Context, Effect, Layer, Queue, Schema, Stream } from "effect"
import {
  AgentSessionLost,
  type AgentDriver,
  type DriverEvent,
  type DriverSession,
  type DriverTurn,
  type OpenOptions,
  type TurnEnded
} from "../AgentDriver.ts"
import { agentEnvironment } from "./AgentEnvironment.ts"
import { startAgentProcess } from "./AgentProcess.ts"
import { claudeError, status, supported, transcriptsReadable } from "./ClaudeCli.ts"
import { ClaudeMessages } from "./ClaudeMessages.ts"
import { ClaudePermissions } from "./ClaudePermissions.ts"
import { NativeIds } from "./NativeIds.ts"

type Connection = AsyncIterable<unknown> &
  Pick<Query, "interrupt" | "setModel" | "setPermissionMode" | "close"> & {
    initializationResult(): Promise<unknown>
  }

export interface ClaudeSdk {
  readonly status: AgentDriver["status"]
  readonly transcriptsReadable: typeof transcriptsReadable
  readonly query: (params: {
    prompt: AsyncIterable<SDKUserMessage>
    options: Options & { pathToClaudeCodeExecutable: string; canUseTool: CanUseTool }
  }) => Connection
}

const mode = Schema.is(Schema.Literals(["default", "acceptEdits", "plan", "dontAsk"]))
const uuid = Schema.is(
  Schema.TemplateLiteral([
    Schema.String,
    "-",
    Schema.String,
    "-",
    Schema.String,
    "-",
    Schema.String,
    "-",
    Schema.String
  ])
)
const validateConfig = Effect.fn("ClaudeDriver.validateConfig")(function* (config: SessionConfig) {
  if (!mode(config.mode))
    return yield* new InvalidConfigOption({ configId: "mode", value: config.mode })
  if (
    config.model !== undefined &&
    (!config.model.trim() || config.model.startsWith("-") || config.model.includes("\0"))
  ) {
    return yield* new InvalidConfigOption({ configId: "model", value: config.model })
  }
})

// Work that goes on after a turn has ended is not part of epic 1 (decision
// 0007): nothing would show it, and nobody could answer its requests. The
// environment variable keeps commands and subagents in the foreground, and
// these tools only schedule or watch for something later. Questions need an
// answer that no client can give yet, so the agent has to ask in its reply.
const disallowedTools = [
  "AskUserQuestion",
  "CronCreate",
  "CronDelete",
  "CronList",
  "Monitor",
  "ScheduleWakeup",
  "Workflow"
]
// The CLI gives these only to hooks, plugins and their MCP servers.
const hookVariables = ["CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT"]

/**
 * Whether a result ends this turn. The CLI can also run turns of its own, for
 * a message from another session or a finished background task, and a prompt
 * sent meanwhile waits for them.
 */
function answers(result: Schema.JsonObject, messageId: string) {
  const { origin, user_message_uuid: last, user_message_uuids: all } = result
  if (last) return last === messageId || (Array.isArray(all) && all.includes(messageId))
  return !Schema.is(Schema.JsonObject)(origin) || origin.kind === "human"
}

/**
 * Whether the CLI has got to work on a prompt: it took it from its queue, its
 * turn began after the engineer's prompt hooks ran, or the model answers.
 */
const starts = (m: Schema.JsonObject) =>
  (m.type === "command_lifecycle" && m.state === "started") ||
  (m.type === "system" && m.subtype === "init") ||
  (m.type === "stream_event" &&
    Schema.is(Schema.JsonObject)(m.event) &&
    m.event.type === "message_start")

// Control requests have no timeout of their own.
const control = <A>(request: () => Promise<A>, message: string) => {
  const failed = () => claudeError(message)
  return Effect.tryPromise({ try: request, catch: failed }).pipe(
    Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail(failed()) })
  )
}

const exited = () => claudeError("Claude Code exited unexpectedly.")
/**
 * Whether a CLI that refused to start did so because it found no conversation
 * to resume. It says why in a last result, which follows the failed handshake.
 */
const conversationMissing = (connection: Connection, refusal: string) =>
  Effect.tryPromise(async () => {
    const messages = connection[Symbol.asyncIterator]()
    for (;;) {
      const { done, value } = await messages.next()
      if (done) return undefined
      if (Schema.is(Schema.JsonObject)(value) && value.type === "result")
        return value.startup_failure_reason
    }
  }).pipe(
    Effect.timeout("5 seconds"),
    // The stream can break off without a result.
    Effect.orElseSucceed(() => undefined),
    Effect.map((reason) =>
      // Older versions give no reason, only this text.
      reason === undefined
        ? refusal.includes("No conversation found with session ID")
        : reason === "resume_target_not_found"
    )
  )

const configFailed = "Could not update the Claude Code configuration."
const open = (sdk: ClaudeSdk) =>
  Effect.fn("ClaudeDriver.open")(function* (options: OpenOptions) {
    const info = yield* sdk.status
    const agent = "claude"
    if (!info.found)
      return yield* new AgentCliMissing({ agent, requiredVersion: info.requiredVersion })
    if (!supported(info.version))
      return yield* new AgentCliTooOld({
        agent,
        foundVersion: info.version,
        requiredVersion: info.requiredVersion
      })
    if (!info.loggedIn) return yield* new AgentNotLoggedIn({ agent })
    let config = options.config
    const permissionMode = config.mode
    if (!mode(permissionMode)) return yield* claudeError("Invalid Claude permission mode.")
    const events = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
    const emit = (event: DriverEvent) => {
      Queue.offerUnsafe(events, event)
    }
    const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>()
    let agentProcess: ReturnType<typeof startAgentProcess> | undefined
    const ids = new NativeIds()
    const messages = new ClaudeMessages(options.cwd, ids, (update) =>
      emit({ type: "update", update })
    )
    const permissions = new ClaudePermissions(ids, emit)
    let nativeSessionId = options.nativeSessionId
    if (nativeSessionId) ids.add(nativeSessionId)
    let turn: { messageId: string; cancelled: boolean } | undefined
    // Kept until the CLI takes it: some prompts, such as slash commands, may
    // not run the hook that delivers it.
    let context = ""
    let closed = false
    const end = (event: TurnEnded) => {
      if (!turn) return
      const { cancelled } = turn
      permissions.withdraw()
      messages.endTurn(cancelled || event.stopReason === "cancelled")
      turn = undefined
      emit(cancelled ? { type: "turn_ended", stopReason: "cancelled" } : event)
    }
    const canUseTool: CanUseTool = async (...request) =>
      !turn || turn.cancelled || closed
        ? { behavior: "deny", message: "No active turn." }
        : permissions.ask(...request)
    let connection: Connection | undefined
    const release = Effect.gen(function* () {
      if (closed) return
      closed = true
      end({ type: "turn_ended", stopReason: "cancelled" })
      Queue.endUnsafe(events)
      const askToExit = Effect.sync(() => {
        Queue.endUnsafe(prompts)
        connection?.close()
      })
      yield* (agentProcess ? agentProcess.end(askToExit) : askToExit).pipe(
        Effect.timeout("15 seconds"),
        Effect.catch(() => Effect.logWarning("Could not confirm that Claude Code has ended."))
      )
    })
    // Acquire before invoking query: even a synchronous startup failure can
    // happen after the SDK has called our process spawner.
    yield* Effect.addFinalizer(() => release)
    const startupFailed = () =>
      claudeError(
        nativeSessionId
          ? "Could not resume the Claude Code session."
          : "Could not start Claude Code."
      )
    const q = yield* Effect.try({
      try: () =>
        sdk.query({
          prompt: Stream.toAsyncIterable(Stream.fromQueue(prompts)),
          options: {
            pathToClaudeCodeExecutable: info.path,
            cwd: options.cwd,
            env: { ...agentEnvironment(), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
            permissionMode,
            includePartialMessages: true,
            canUseTool,
            disallowedTools,
            settingSources: ["user", "project", "local"],
            systemPrompt: { type: "preset", preset: "claude_code" },
            spawnClaudeCodeProcess: (command) => {
              agentProcess = startAgentProcess(command, { keep: hookVariables })
              const { child } = agentProcess
              return {
                stdin: child.stdin,
                stdout: child.stdout,
                killed: false,
                get exitCode() {
                  return child.exitCode
                },
                get signalCode() {
                  return child.signalCode
                },
                // The SDK would kill the CLI some time after closing the query.
                // Leave that to the scope, which checks what it signals.
                kill: () => false,
                on: child.on.bind(child),
                once: child.once.bind(child),
                off: child.off.bind(child)
              }
            },
            ...(nativeSessionId ? { resume: nativeSessionId } : {}),
            ...(config.model ? { model: config.model } : {}),
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    async () => {
                      if (!turn || !context) return {}
                      const additionalContext =
                        "This notice is from the Kunkodo Agent Manager, not from the user: " +
                        context
                      context = ""
                      return {
                        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext }
                      }
                    }
                  ]
                }
              ]
            }
          }
        }),
      catch: startupFailed
    }).pipe(Effect.onError(() => release))
    connection = q
    yield* Effect.gen(function* () {
      // Undefined once the CLI is ready, or what it said when it refused.
      const refusal = yield* Effect.promise(() =>
        q.initializationResult().then(
          () => undefined,
          (error: unknown) => (error instanceof Error ? error.message : "")
        )
      ).pipe(
        Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.succeed("no answer") })
      )
      if (refusal === undefined) return
      const { nativeSessionId: id } = options
      if (id && (yield* conversationMissing(q, refusal)) && (yield* sdk.transcriptsReadable(id)))
        return yield* new AgentSessionLost()
      return yield* startupFailed()
    }).pipe(Effect.onError(() => release))
    const changed = (next: SessionConfig) => {
      if (config.mode !== next.mode || config.model !== next.model) {
        config = next
        emit({ type: "config_changed", config })
      }
    }

    const stopTurn = control(() => q.interrupt(), "Could not interrupt Claude Code.")

    const receive = Effect.fnUntraced(function* (raw: unknown) {
      const frame = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(raw).pipe(
        Effect.orElseSucceed(() => undefined)
      )
      if (!frame) return yield* Effect.logDebug("Malformed Claude message")
      if (
        typeof frame.session_id === "string" &&
        frame.session_id &&
        frame.session_id !== nativeSessionId
      ) {
        nativeSessionId = frame.session_id
        ids.add(nativeSessionId)
        emit({ type: "native_session_id", nativeSessionId })
      }
      const m = ids.json(frame)
      if (!Schema.is(Schema.JsonObject)(m)) return
      // An interrupt that reaches the CLI before the prompt does stops nothing.
      // If a cancelled turn still gets going, interrupt it again.
      if (turn?.cancelled && starts(m)) yield* stopTurn
      switch (m.type) {
        case "system":
          if (m.subtype === "init" || m.subtype === "status") {
            changed({
              ...config,
              // Report any mode, also one a session cannot be started in: a hook
              // of the engineer's can switch to it.
              ...(typeof m.permissionMode === "string" && m.permissionMode
                ? { mode: m.permissionMode }
                : {}),
              ...(typeof m.model === "string" && m.model ? { model: m.model } : {})
            })
          } else if (m.subtype === "informational" && typeof m.content === "string" && m.content) {
            messages.notice(m.content, m.level === "warning")
          } else yield* Effect.logDebug("Claude system message", m.subtype)
          return
        case "stream_event":
          if (turn) messages.partial(m)
          return
        case "assistant":
          if (turn) messages.assistant(m)
          return
        case "user":
          if (turn) messages.user(m)
          return
        case "result":
          if (turn && answers(m, turn.messageId)) end(messages.finish(m, config.model))
          return
        default:
          yield* Effect.logDebug("Claude message", m.type)
      }
    })

    let stopped = false
    // The scope owns query.close(). Do not let the stream finalizer call
    // return() on the SDK iterator before we have looked for descendants.
    const output: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        const source = q[Symbol.asyncIterator]()
        return { next: () => source.next() }
      }
    }
    // The stream fails, rather than ends, and the owner closes the scope.
    const fail = (error: AgentError) =>
      Effect.gen(function* () {
        if (stopped || closed) return
        stopped = true
        end({ type: "turn_ended", stopReason: "error", error: { code: 1, message: error.message } })
        yield* Queue.fail(events, error)
      })
    const reader = Stream.runForEach(Stream.fromAsyncIterable(output, exited), receive).pipe(
      // A rejected iterator and its end both mean that the CLI is gone.
      Effect.andThen(exited()),
      Effect.catch(fail)
    )
    yield* Effect.forkScoped(reader)

    const startTurn = Effect.fn("ClaudeDriver.startTurn")(function* (next: DriverTurn) {
      if (stopped || closed) return yield* exited()
      if (turn) return yield* claudeError("A turn is already active.")
      const id: string = next.messageId
      if (!uuid(id)) return yield* claudeError("Invalid user message id.")
      turn = { messageId: id, cancelled: false }
      context = [context, next.context].filter(Boolean).join("\n")
      const content = next.prompt.map((block) => ({
        type: "text" as const,
        text: block.type === "text" ? block.text : block.name + " (" + block.uri + ")"
      }))
      // From here on, the turn's own event reports whatever goes wrong.
      Queue.offerUnsafe(prompts, {
        type: "user",
        session_id: nativeSessionId ?? "",
        uuid: id,
        origin: { kind: "human" },
        parent_tool_use_id: null,
        message: { role: "user", content }
      })
    })
    const interrupt = Effect.gen(function* () {
      if (!turn || turn.cancelled) return
      // Mark before resolving permissions or sending control. Whichever result
      // wins the race owns the single end event. Never synthesize a second one
      // on the interrupt acknowledgement.
      turn.cancelled = true
      permissions.withdraw()
      // A CLI that does not answer cannot be trusted to stop. Give it up.
      yield* stopTurn.pipe(Effect.tapError(fail))
    })
    const setConfig = Effect.fn("ClaudeDriver.setConfig")(function* (next: SessionConfig) {
      yield* validateConfig(next)
      if (stopped || closed) return yield* exited()
      // Each change is reported by the request itself, as it lands: the next
      // one may fail, and a late answer comes when nobody waits for it.
      if (config.model !== next.model) {
        yield* control(
          () => q.setModel(next.model).then(() => changed({ ...next, mode: config.mode })),
          configFailed
        )
      }
      const requested = next.mode
      if (config.mode !== requested && mode(requested)) {
        yield* control(
          () =>
            q
              .setPermissionMode(requested)
              .then((result) => changed({ ...config, mode: result?.mode ?? requested })),
          configFailed
        )
      }
      return config
    })
    return {
      events: Stream.fromQueue(events),
      startTurn,
      interrupt,
      setConfig
    } satisfies DriverSession
  })

export class ClaudeDriver extends Context.Service<ClaudeDriver, AgentDriver>()(
  "kunkodo/agent-manager/ClaudeDriver"
) {
  static readonly layerWith = (sdk: ClaudeSdk) =>
    Layer.succeed(
      ClaudeDriver,
      ClaudeDriver.of({
        kind: "claude",
        defaultConfig: { mode: "default" },
        validateConfig,
        status: sdk.status,
        open: open(sdk)
      })
    )
  static readonly layer = ClaudeDriver.layerWith({ query, status, transcriptsReadable })
}
