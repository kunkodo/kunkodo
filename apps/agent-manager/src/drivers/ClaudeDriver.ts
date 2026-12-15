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
import { TransformStream } from "node:stream/web"
import type {
  AgentDriver,
  DriverEvent,
  DriverSession,
  DriverTurn,
  OpenOptions,
  TurnEnded
} from "../AgentDriver.ts"
import { childEnvironment, claudeError, status, supported } from "./ClaudeCli.ts"
import { ClaudeMessages, resultEnd } from "./ClaudeMessages.ts"
import { ClaudePermissions } from "./ClaudePermissions.ts"
import { ClaudeProcess } from "./ClaudeProcess.ts"

type Connection = AsyncIterable<unknown> &
  Pick<Query, "interrupt" | "setModel" | "setPermissionMode" | "close"> & {
    initializationResult(): Promise<unknown>
  }

export interface ClaudeSdk {
  readonly status: AgentDriver["status"]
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

function redactText(text: string, ids: Set<string>) {
  for (const id of ids) text = text.replaceAll(id, "[session]")
  return text
}

function redact(value: Schema.Json, ids: Set<string>): Schema.Json {
  if (typeof value === "string") return redactText(value, ids)
  if (!value || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((item) => redact(item, ids))
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redactText(key, ids), redact(item, ids)])
  )
}

const exited = () => claudeError("Claude Code exited unexpectedly.")
const configFailed = () => claudeError("Could not update the Claude Code configuration.")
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
    const input = new TransformStream<SDKUserMessage, SDKUserMessage>()
    const writer = input.writable.getWriter()
    const child = new ClaudeProcess()
    const messages = new ClaudeMessages(options.cwd, (update) => emit({ type: "update", update }))
    const permissions = new ClaudePermissions(emit)
    let nativeSessionId = options.nativeSessionId
    const ids = new Set(nativeSessionId ? [nativeSessionId] : [])
    let turn:
      | {
          messageId: string
          cancelled: boolean
          context: string | undefined
          retryInterrupt: boolean
        }
      | undefined
    let closed = false
    const end = (event: TurnEnded) => {
      if (!turn) return
      permissions.withdraw()
      const { cancelled } = turn
      turn = undefined
      emit(cancelled ? { type: "turn_ended", stopReason: "cancelled" } : event)
    }
    const canUseTool: CanUseTool = async (name, raw, opts) => {
      if (!turn || turn.cancelled || closed || !Schema.is(Schema.JsonObject)(raw))
        return { behavior: "deny", message: "No active turn." }
      const safe = redact(raw, ids)
      if (!Schema.is(Schema.JsonObject)(safe))
        return { behavior: "deny", message: "Invalid tool input." }
      if (name === "ExitPlanMode") messages.plan(safe)
      return permissions.ask(redactText(name, ids), safe, {
        ...opts,
        toolUseID: redactText(opts.toolUseID, ids),
        ...(opts.title ? { title: redactText(opts.title, ids) } : {}),
        ...(opts.description ? { description: redactText(opts.description, ids) } : {}),
        ...(opts.decisionReason ? { decisionReason: redactText(opts.decisionReason, ids) } : {})
      })
    }
    let connection: Connection | undefined
    const release = Effect.gen(function* () {
      if (closed) return
      closed = true
      end({ type: "turn_ended", stopReason: "cancelled" })
      Queue.endUnsafe(events)
      yield* Effect.tryPromise({
        try: () =>
          child.stop(() => {
            void writer.close().catch(() => {
              /* The SDK may have cancelled input already. */
            })
            connection?.close()
          }),
        catch: () => claudeError("Could not stop Claude Code.")
      }).pipe(
        Effect.timeout("8 seconds"),
        Effect.catch(() => Effect.logWarning("Could not confirm Claude Code shutdown."))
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
          prompt: input.readable,
          options: {
            pathToClaudeCodeExecutable: info.path,
            cwd: options.cwd,
            env: childEnvironment(),
            permissionMode,
            includePartialMessages: true,
            canUseTool,
            disallowedTools: ["AskUserQuestion", "ExitPlanMode"],
            settingSources: ["user", "project", "local"],
            systemPrompt: { type: "preset", preset: "claude_code" },
            spawnClaudeCodeProcess: child.spawn,
            ...(nativeSessionId ? { resume: nativeSessionId } : {}),
            ...(config.model ? { model: config.model } : {}),
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    async () => {
                      const context = turn?.context
                      if (!context) return {}
                      if (turn) turn.context = undefined
                      return {
                        hookSpecificOutput: {
                          hookEventName: "UserPromptSubmit",
                          additionalContext: "Kunkodo Agent Manager notice: " + context
                        }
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
    yield* Effect.tryPromise({ try: () => q.initializationResult(), catch: startupFailed }).pipe(
      Effect.timeout("60 seconds"),
      Effect.mapError(startupFailed),
      Effect.onError(() => release)
    )
    const changed = (next: SessionConfig) => {
      if (config.mode !== next.mode || config.model !== next.model) {
        config = next
        emit({ type: "config_changed", config })
      }
    }

    const stopTurn = Effect.tryPromise({
      try: () => q.interrupt(),
      catch: () => claudeError("Could not interrupt Claude Code.")
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(() => claudeError("Could not interrupt Claude Code."))
    )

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
      const m = redact(frame, ids)
      if (!Schema.is(Schema.JsonObject)(m)) return
      if (
        turn?.retryInterrupt &&
        (m.type === "stream_event" || (m.type === "system" && m.subtype === "init"))
      ) {
        turn.retryInterrupt = false
        // A failed second interrupt invalidates this process. The reader
        // closes the turn and fails its stream just as it does on EOF.
        yield* stopTurn
      }
      switch (m.type) {
        case "system":
          if (m.subtype === "init" || m.subtype === "status") {
            changed({
              ...config,
              ...(mode(m.permissionMode) ? { mode: m.permissionMode } : {}),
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
          if (!turn || (m.user_message_uuid && m.user_message_uuid !== turn.messageId)) return
          messages.finish(m, config.model)
          end(resultEnd(m))
          return
        default:
          yield* Effect.logDebug("Claude message", m.type)
      }
    })

    let stopped = false
    // The scope owns query.close(). Do not let the stream finalizer call
    // return() on the SDK iterator before we can snapshot descendants.
    const output: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        const source = q[Symbol.asyncIterator]()
        return { next: () => source.next() }
      }
    }
    const reader = Effect.gen(function* () {
      // A rejected iterator and EOF both mean the live CLI is gone.
      yield* Stream.runForEach(Stream.fromAsyncIterable(output, exited), receive).pipe(
        Effect.ignore
      )
      stopped = true
      if (!closed) {
        const error = exited()
        end({ type: "turn_ended", stopReason: "error", error: { code: 1, message: error.message } })
        yield* Queue.fail(events, error)
      }
    })
    yield* Effect.forkScoped(reader)

    const startTurn = Effect.fn("ClaudeDriver.startTurn")(function* ({
      prompt,
      messageId,
      context
    }: DriverTurn) {
      if (stopped || closed) return yield* exited()
      if (turn) return yield* claudeError("A turn is already active.")
      const id: string = messageId
      if (!uuid(id)) return yield* claudeError("Invalid user message id.")
      turn = { messageId, cancelled: false, context, retryInterrupt: false }
      const content = prompt.map((block) => ({
        type: "text" as const,
        text: block.type === "text" ? block.text : block.name + " (" + block.uri + ")"
      }))
      yield* Effect.tryPromise({
        try: () =>
          writer.write({
            type: "user",
            session_id: nativeSessionId ?? "",
            uuid: id,
            origin: { kind: "human" },
            parent_tool_use_id: null,
            message: { role: "user", content }
          }),
        catch: () => {
          turn = undefined
          return claudeError("Claude Code did not accept the prompt.")
        }
      })
    })
    const interrupt = Effect.gen(function* () {
      if (!turn || turn.cancelled) return
      // Mark before resolving permissions or sending control. Whichever result
      // wins the race owns the single end event. Never synthesize a second one
      // on the interrupt acknowledgement.
      const active = turn
      active.cancelled = true
      permissions.withdraw()
      const receipt = yield* stopTurn.pipe(Effect.onError(() => release))
      // SDK receipts can name stdin commands that survived the interrupt
      // because the CLI had not yet armed the turn's abort controller.
      if (receipt?.still_queued.includes(active.messageId)) active.retryInterrupt = true
    })
    const setConfig = Effect.fn("ClaudeDriver.setConfig")(function* (next: SessionConfig) {
      yield* validateConfig(next)
      if (stopped || closed) return yield* exited()

      if (config.model !== next.model) {
        yield* Effect.tryPromise({ try: () => q.setModel(next.model), catch: configFailed })
      }
      const requested = next.mode
      if (config.mode !== requested && mode(requested)) {
        const result = yield* Effect.tryPromise({
          try: () => q.setPermissionMode(requested),
          catch: configFailed
        })
        if (result?.mode && result.mode !== requested) {
          changed({ ...next, mode: result.mode })
          return
        }
      }
      config = next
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
  static readonly layer = ClaudeDriver.layerWith({ query, status })
}
