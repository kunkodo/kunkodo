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
  type AgentMode,
  type SessionConfig
} from "@kunkodo/protocol"
import {
  type Cause,
  Context,
  Deferred,
  Effect,
  Layer,
  Queue,
  Result,
  Schema,
  Semaphore,
  Stream
} from "effect"
import { setImmediate } from "node:timers/promises"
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
import { endLeftoversOf } from "./AgentCli.ts"
import {
  claudeCli,
  claudeError,
  hookVariables,
  status,
  supported,
  findTranscripts
} from "./ClaudeCli.ts"
import { ClaudeMessages } from "./ClaudeMessages.ts"
import { asSpawned, fallbackModels, listModels } from "./ClaudeModels.ts"
import { sayModes } from "./ClaudeOutput.ts"
import { ClaudePermissions } from "./ClaudePermissions.ts"
import { NativeIds } from "./NativeIds.ts"
import {
  claudeCheckerTools,
  claudeMcpOptions,
  kunkodoInstructions,
  kunkodoServer
} from "../AgentMcp.ts"

type Connection = AsyncIterable<unknown> &
  Pick<Query, "interrupt" | "setModel" | "setPermissionMode" | "close" | "mcpServerStatus"> & {
    initializationResult(): Promise<unknown>
  }

export interface ClaudeSdk {
  readonly status: AgentDriver["status"]
  readonly findTranscripts: typeof findTranscripts
  readonly endLeftovers: AgentDriver["endLeftovers"]
  readonly query: (params: {
    prompt: AsyncIterable<SDKUserMessage>
    options: Options & { pathToClaudeCodeExecutable: string; canUseTool: CanUseTool }
  }) => Connection
}

const Mode = Schema.Literals([
  "default",
  "acceptEdits",
  "plan",
  "dontAsk",
  "auto",
  "bypassPermissions"
])
type Mode = typeof Mode.Type
const isMode = Schema.is(Mode)
/**
 * The modes in which Claude does more than edit without asking the user: in
 * `auto` a classifier decides, and in `bypassPermissions` nobody does. The CLI
 * may be in one of them only because the user chose it.
 */
const isUnasked = (mode: Mode) => mode === "auto" || mode === "bypassPermissions"
/**
 * What a client shows of each mode. No description promises that the engineer
 * is asked: in every mode their own Claude Code rules and hooks can allow a
 * call in their place (decision 0017).
 *
 * `loosens`: Claude can do something without asking the engineer that it asks
 * about in `default`. `plan` counts, on the side of caution: where there is an
 * `auto` mode, Claude Code's classifier decides on commands while it plans, by
 * Claude Code's own default (`useAutoModeDuringPlan`), so a command can run
 * that `default` would have asked about. `dontAsk` does not count: it refuses
 * what the engineer's rules do not allow.
 */
const modes: Record<Mode, Omit<AgentMode, "id">> = {
  default: {
    name: "Ask",
    description:
      "Asks you before edits and commands. Your own Claude Code rules and hooks can still allow one without asking.",
    loosens: false
  },
  acceptEdits: {
    name: "Accept edits",
    description:
      "Changes files in the session's folder without asking. It asks before other commands, unless your own Claude Code rules or hooks allow them.",
    loosens: true
  },
  plan: {
    name: "Plan",
    description:
      "Reads and plans, and asks you to approve the plan before it changes files. Your own Claude Code rules and hooks can still allow a change without asking, and where Claude Code has an automatic mode, its classifier can let commands run meanwhile.",
    loosens: true
  },
  dontAsk: {
    name: "Don't ask",
    description:
      "Never asks for permission. What your own Claude Code rules and hooks do not allow is refused.",
    loosens: false
  },
  auto: {
    name: "Auto",
    description:
      "Claude Code's classifier decides in your place what may run, and asks you when it cannot decide.",
    loosens: true
  },
  bypassPermissions: {
    name: "Full access",
    description: "Edits and commands run without approval.",
    loosens: true
  }
}
/** What a client is offered: each mode, as it is shown. */
export const offeredModes = Mode.literals.map((id): AgentMode => ({ id, ...modes[id] }))

/**
 * A checker session's mode (decision-review 0003): it asks nobody, and with
 * only the tools that read (`claudeCheckerTools`), Kunkodo's MCP server alone
 * (`strictMcpConfig`) and every request refused, it can change nothing.
 */
const checkerMode: Mode = "dontAsk"

/** What the engineer sees a mode called, in every notice and error. */
const nameOf = (mode: string) => (isMode(mode) ? modes[mode].name : mode)
/** The CLI also calls the default mode "manual". The SDK knows, in some places. */
const modeNamed = (said: unknown) => (said === "manual" ? "default" : said)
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
/**
 * The setting that plans with another model. The CLI then names only the one
 * that it does not plan with, so Kunkodo could neither show nor keep it. It
 * ignores case and space in this name, and takes a suffix such as `[1m]`.
 */
const isOpusPlan = (model: string) => /^\s*opusplan\s*(\[.*\]\s*)?$/i.test(model)
const validateConfig = Effect.fn("ClaudeDriver.validateConfig")(function* (config: SessionConfig) {
  if (!isMode(config.mode))
    return yield* new InvalidConfigOption({ configId: "mode", value: config.mode })
  if (
    config.model !== undefined &&
    (!config.model.trim() ||
      config.model.startsWith("-") ||
      config.model.includes("\0") ||
      isOpusPlan(config.model))
  ) {
    return yield* new InvalidConfigOption({ configId: "model", value: config.model })
  }
})

// What epic 1 cannot show or answer (decision 0007) is off, as it is for Codex.
// The environment variable keeps commands in the foreground.
const disallowedTools = [
  // Goals keep a session working by itself.
  "SetGoal",
  // Subagents: what starts one, under its older name too, and what talks to one.
  // A message also wakes one that has finished.
  "Agent",
  "Task",
  "ListAgents",
  "SendMessage",
  "SubagentHandback",
  // These only schedule or watch for something later.
  "CronCreate",
  "CronDelete",
  "CronList",
  "Monitor",
  "RemoteTrigger",
  "ScheduleWakeup",
  "Workflow"
]

const object = Schema.is(Schema.JsonObject)

const ServerStatus = Schema.Struct({ name: Schema.String, status: Schema.String })
const isServerStatus = Schema.is(ServerStatus)

/**
 * How Kunkodo's MCP server stands in a list of servers that the CLI reports:
 * `connected`, `pending`, `missing`, or what else the CLI says of it.
 * `alwaysLoad` has the CLI connect before its first report, but one that is
 * still `pending` then is asked about again (`mcpRechecks`).
 */
export const kunkodoStatus = (servers: unknown): string | undefined => {
  if (!Array.isArray(servers)) return undefined
  const ours = servers.find((server) => isServerStatus(server) && server.name === kunkodoServer)
  return isServerStatus(ours) ? ours.status : "missing"
}

/** How often, and how far apart, a server still `pending` is asked about. */
export const mcpRechecks = { times: 5, apart: "2 seconds" } as const

/** The notice for it, in our words: the CLI's can name the account. */
const mcpNotice = (problem: string) =>
  [
    "Kunkodo's tools are not available to Claude",
    problem === "pending"
      ? "Claude Code did not connect to the Agent Manager's MCP server in time. Claude cannot read or write workstreams until it does, at the latest with its next process."
      : problem === "missing"
        ? "Claude Code did not load the Agent Manager's MCP server, which your Claude Code settings can rule out. Claude cannot read or write workstreams in this session until it does."
        : `Claude Code could not connect to the Agent Manager's MCP server (${problem === "needs-auth" ? "it asked for a login" : problem === "disabled" ? "it is turned off" : "it failed"}). Claude cannot read or write workstreams until its next process.`
  ] as const

/** The client ids of the user messages that a message of the CLI is about. */
function namedIn(m: Schema.JsonObject): ReadonlyArray<Schema.Json> | undefined {
  const { command_uuid, user_message_uuid: last, user_message_uuids: all } = m
  if (Array.isArray(all) && all.length) return all
  if (last) return [last]
  // Also sent while a message waits, and again once it is done.
  return m.type === "command_lifecycle" && m.state === "started" && command_uuid
    ? [command_uuid]
    : undefined
}

/** The result of a tool call, if a message has it. */
const resultOf = ({ message }: Schema.JsonObject, toolUseID: string) =>
  object(message) && Array.isArray(message.content)
    ? message.content.find(
        (block) => object(block) && block.type === "tool_result" && block.tool_use_id === toolUseID
      )
    : undefined

/** The models that can be chosen, and the one in effect if it is none of these. */
const namesOpusPlan = (models: unknown) =>
  Array.isArray(models) &&
  models.some((m) => object(m) && typeof m.value === "string" && isOpusPlan(m.value))

/** What the CLI says of itself once it is ready. Older versions say less. */
const Handshake = Schema.Struct({
  current_permission_mode: Schema.optionalKey(Schema.String),
  models: Schema.optionalKey(Schema.Json),
  resumes_deferred_tool: Schema.optionalKey(Schema.Boolean)
})

/** A mode that the user chose. It stands until they choose again. */
interface Choice {
  readonly mode: Mode
  /** The turn whose plan it came with. It stands no longer than that runs. */
  readonly plannedIn?: Turn | undefined
}
/** An approval that the CLI was given, and has not given a result for. */
interface Approval {
  readonly toolUseID: string
  /** The mode that the user chose with it. */
  readonly mode: Mode
  /** Completed with whether it has left plan mode. */
  readonly result: Deferred.Deferred<boolean>
}

interface Turn {
  readonly messageId: string
  cancelled: boolean
  /** It has ended, or the CLI has said that its prompt is over. */
  over: boolean
  /**
   * Whether what the CLI sends is about this turn, as far as it has said. It
   * also runs turns of its own, for a message from another session, a finished
   * background task or a tool call it had put off, and a prompt sent meanwhile
   * waits for them.
   */
  ours: boolean | undefined
  /** Whether it has been about this turn before. */
  begun: boolean
  /** Completed once the SDK has written the prompt to the CLI. */
  readonly written: Deferred.Deferred<void>
  /** Completed once the CLI has said that it has the prompt, or the turn has ended. */
  readonly accepted: Deferred.Deferred<void>
}

/**
 * How a turn ends whose prompt the CLI reports as over, when no result says
 * more. Any other state, such as "queued", does not end it.
 */
const overs: Record<string, TurnEnded> = {
  completed: { type: "turn_ended", stopReason: "end_turn" },
  cancelled: { type: "turn_ended", stopReason: "cancelled" },
  discarded: {
    type: "turn_ended",
    stopReason: "error",
    error: { code: 1, message: "Claude Code dropped the prompt." }
  }
}

/**
 * Whether the CLI has got to work on a prompt: it took it from its queue, its
 * turn began after the engineer's prompt hooks ran, or the model answers.
 */
const starts = (m: Schema.JsonObject) =>
  (m.type === "command_lifecycle" && m.state === "started") ||
  (m.type === "system" && m.subtype === "init") ||
  (m.type === "stream_event" && object(m.event) && m.event.type === "message_start")

// Control requests have no timeout of their own. "silent" when there is no
// answer in time: the CLI may or may not have done it, or do it yet.
const control = <A>(request: () => Promise<A>, message: string) =>
  Effect.tryPromise({ try: request, catch: () => claudeError(message) }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.succeed("silent" as const)
    })
  )

// How long the CLI may take to accept a prompt. It does so before it runs the
// engineer's hooks, so this has nothing to do with how long those take.
const acceptTime = "30 seconds"
// A CLI that says so at all says it has a prompt within milliseconds.
const silenceTime = "2 seconds"
// How long its result may take once the CLI has reported a prompt as over. The
// result is sent within milliseconds of that, and usually before it.
const resultTime = "2 seconds"
// How long a turn may take to end once the CLI has confirmed an interrupt. The
// session manager gives a cancel 10 seconds in all.
const endTime = "8 seconds"
// How long a change of the config waits for an approval that the CLI still acts
// on. That can take as long as the engineer's hooks do. The session manager gives
// a change 10 seconds in all.
const configWait = "5 seconds"
const stillApproving = () =>
  claudeError(
    "Claude Code is still acting on the approved plan. Try again in a moment, or cancel the turn."
  )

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
/** It names the mode only if it is one of ours: the CLI can say anything. */
const switchedTo = (mode: unknown) =>
  isMode(mode)
    ? `Claude Code switched to the permission mode "${modes[mode].name}", which you did not choose`
    : "Claude Code switched to a permission mode that Kunkodo does not offer"
/** Why the CLI refuses a mode. Its own text can say more than we may show. */
const ruledOut = (mode: Mode) =>
  mode === "auto"
    ? 'Claude Code does not allow the mode "Auto" here. Its settings, your organization, your plan or the model rule it out.'
    : mode === "bypassPermissions"
      ? "Claude Code does not allow full access here. Its settings or your organization rule it out."
      : `Claude Code did not take the mode "${modes[mode].name}".`
const unavailable = (mode: Mode) =>
  isUnasked(mode) ? `${ruledOut(mode)} Choose another mode.` : configFailed
/** The one refusal of full access that is only about how the process was started. */
const lacksFlag = (refusal: string) =>
  refusal.includes("the session was not launched with --dangerously-skip-permissions")
const changeUnknown = () =>
  claudeError(
    "Claude Code did not confirm a change of mode or model, so its process was ended. The session goes on with the config it had."
  )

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
    /** The model, and the mode that the CLI is in. */
    let config = options.checker ? { ...options.config, mode: checkerMode } : options.config
    const permissionMode = config.mode
    if (!isMode(permissionMode)) return yield* claudeError("Invalid Claude permission mode.")
    // The CLI can switch to full access only when it was started with a flag.
    // The flag is not harmless: with it, a CLI that runs as root does not start
    // in any mode. So it is only there when the user has chosen full access, and
    // a later change to that needs a new process.
    const fullAccess = permissionMode === "bypassPermissions"
    /** A mode that the user chose and only the next process can be in. */
    let later: { readonly mode?: Mode } = {}
    /** What the user is shown, and what the next process is opened with. */
    const shown = (): SessionConfig => ({ ...config, ...later })
    let retired = false
    /** What the CLI was in before it went to plan mode, if this process knows. */
    let beforePlan: string | undefined
    /** The user's latest choice of a mode. */
    let choice: Choice | undefined
    const stands = (one: Choice) => {
      const { plannedIn } = one
      return one === choice && !plannedIn?.cancelled && !plannedIn?.over
    }
    /** The choice that the CLI is being asked for. */
    let switching: Choice | undefined
    /** The one that it has confirmed last, while that still stood. */
    let counted: Choice | undefined
    let approval: Approval | undefined
    /** How many approvals hold the mode, or wait to. */
    let approvals = 0
    /** A mode that came with a plan, from its result until it is settled. */
    let planned: Mode | undefined
    /** Completed once this process runs no turn any more. See `isDone`. */
    const finished = Deferred.makeUnsafe<void>()
    /**
     * Whether this process has no turn and will have none. What it says of its
     * mode is of no interest then, and a change is only for the next process.
     */
    const isDone = () => retired && turn === undefined
    const scope = yield* Effect.scope
    const events = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
    const emit = (event: DriverEvent) => {
      Queue.offerUnsafe(events, event)
    }
    const ids = new NativeIds()
    const messages = new ClaudeMessages(options.cwd, ids, (update) =>
      emit({ type: "update", update })
    )
    const permissions = new ClaudePermissions(ids, emit, {
      modes: () => [
        "default",
        "acceptEdits",
        "auto",
        ...(beforePlan === "bypassPermissions" ? (["bypassPermissions"] as const) : [])
      ],
      approve: (mode, toolUseID, give) => approve({ mode, plannedIn: turn }, toolUseID, give)
    })
    let nativeSessionId = options.nativeSessionId
    if (nativeSessionId) ids.add(nativeSessionId)
    /** Whether the CLI has said if Kunkodo's MCP server connected. */
    let mcpReported = false
    let turn: Turn | undefined
    // Whether the CLI says of each prompt when it has it and starts on it, as
    // newer versions do. The first message of any turn shows whether it does.
    let tellsPrompts = false
    // Whether it starts with a turn of its own, for a tool call it had put off.
    let resuming = false
    const isOurs = (current: Turn) => current.ours ?? (!tellsPrompts && !resuming)
    const accept = ({ accepted }: Turn) => {
      Deferred.doneUnsafe(accepted, Effect.void)
    }
    // Kept until the CLI takes it: some prompts, such as slash commands, may
    // not run the hook that delivers it.
    let context = ""
    // Set when the process can no longer be used, and when it is being ended.
    let stopped = false
    let closed = false

    const end = (event: TurnEnded) => {
      if (!turn) return
      const current = turn
      const { cancelled } = current
      permissions.withdraw()
      messages.endTurn(cancelled || event.stopReason === "cancelled")
      turn = undefined
      // For when the turn ends after the result of an approval, but before the
      // request for the plan's mode goes out: it must not go out any more.
      current.over = true
      settleMode()
      emit(cancelled ? { type: "turn_ended", stopReason: "cancelled" } : event)
      if (retired) Deferred.doneUnsafe(finished, Effect.void)
      accept(current)
    }

    /**
     * A turn leaves nothing unsettled behind. When the CLI can still act on an
     * approval, or on a change of the mode, nobody could tell later what a late
     * message is about. So the next turn gets a new process.
     */
    const settleMode = () => {
      if (closed) return
      const confirmed = switching !== undefined && counted === switching
      // A plan's mode counts from the approval's result on, before it is asked
      // for: the next prompt would otherwise meet a process that is being asked.
      const unanswered = (switching !== undefined || planned !== undefined) && !confirmed
      // Nor does one that is given up run another turn. The manager could hand out
      // the next prompt before it hears of that.
      if (stopped || approval || unanswered || stray !== undefined) {
        // The next process starts in it, so there is nothing to tell.
        if (planned === "default" && !stopped) changed({ ...config, mode: planned })
        else if (planned && unanswered) giveUpOn(planned)
        if (!retired) emit({ type: "retired" })
        retired = true
      }
    }
    /** A plan's mode has not come about, and this process ends with the turn. */
    const giveUpOn = (mode: Mode) => {
      // Once is enough: the end of the turn can follow from this.
      planned = undefined
      changed({ ...config, mode: "default" })
      messages.notice(
        `Claude Code did not confirm the mode "${modes[mode].name}"`,
        'The session goes on in "Ask", where Claude asks before each edit and command. Its next turn runs in a new process.'
      )
    }

    // ── In the order the CLI sent it ────────────────────────────────────────

    // The SDK hands over messages through a queue of its own, but calls back
    // for a permission or a hook at once. What such a call is about can depend
    // on messages that still wait, so everything goes through this inbox.
    const inbox = yield* Queue.unbounded<Effect.Effect<void, AgentError>, AgentError | Cause.Done>()
    const gone = Promise.withResolvers<false>()
    // Whether we have taken every message that the SDK has.
    let caughtUp = false
    const behind = () => !caughtUp && !stopped && !closed
    /** Runs `self` after everything the CLI has sent so far. False if it never can. */
    const inOrder = async (self: () => Effect.Effect<void, AgentError>) => {
      do await setImmediate()
      while (behind())
      const done = Promise.withResolvers<true>()
      const added = Queue.offerUnsafe(
        inbox,
        Effect.suspend(self).pipe(Effect.andThen(Effect.sync(() => done.resolve(true))))
      )
      return added && Promise.race([done.promise, gone.promise])
    }

    const canUseTool: CanUseTool = async (...request) => {
      let answer: ReturnType<CanUseTool> | undefined
      // Nothing of a checker's ever reaches the engineer.
      if (!options.checker)
        await inOrder(() =>
          Effect.sync(() => {
            if (turn && isOurs(turn) && !turn.cancelled && !closed && !stopped)
              answer = permissions.ask(...request)
          })
        )
      const result = (await answer) ?? {
        behavior: "deny" as const,
        message: options.checker
          ? "This checker session is read-only: it cannot ask for permission."
          : "No active turn."
      }
      // Remember the denial before the SDK can send its tool result.
      const { toolUseID } = request[2]
      if (result.behavior === "deny" && toolUseID) messages.denied(toolUseID)
      return result
    }

    // ── The process ─────────────────────────────────────────────────────────

    const prompts = yield* Queue.unbounded<SDKUserMessage, Cause.Done>()
    // The SDK asks for the next prompt once it has written one.
    async function* handedOver(source: AsyncIterable<SDKUserMessage>) {
      for await (const prompt of source) {
        yield prompt
        if (turn && turn.messageId === prompt.uuid) Deferred.doneUnsafe(turn.written, Effect.void)
      }
    }
    let agentProcess: ReturnType<typeof startAgentProcess> | undefined
    let connection: Connection | undefined
    const release = Effect.gen(function* () {
      if (closed) return
      closed = true
      gone.resolve(false)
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
        (nativeSessionId
          ? "Could not resume the Claude Code session."
          : "Could not start Claude Code.") +
          (fullAccess && process.getuid?.() === 0
            ? " It does not start with full access as root. Choose another mode."
            : "")
      )
    const q = yield* Effect.try({
      try: () =>
        sdk.query({
          prompt: handedOver(Stream.toAsyncIterable(Stream.fromQueue(prompts))),
          options: {
            pathToClaudeCodeExecutable: info.path,
            cwd: options.cwd,
            env: { ...agentEnvironment(), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
            permissionMode,
            ...(fullAccess ? { allowDangerouslySkipPermissions: true } : {}),
            // Rather than refuse a call that the classifier cannot look at.
            askWhenAutoModeCannotCheck: true,
            includePartialMessages: true,
            canUseTool,
            disallowedTools,
            // Kunkodo's MCP server for this process, beside the engineer's own.
            ...claudeMcpOptions(options.kunkodo, options.checker),
            // A checker reads, and has Kunkodo's MCP server alone: the
            // engineer's own servers have tools that can write.
            ...(options.checker ? { tools: [...claudeCheckerTools], strictMcpConfig: true } : {}),
            // A checker loads no settings of the engineer's, and every hook is
            // off from the CLI's own arguments on: user settings can run
            // commands of their own, as a provider's login refresh. Managed
            // settings still count (decision-review 0012).
            ...(options.checker
              ? {
                  settingSources: [],
                  settings: { disableAllHooks: true },
                  settingsDelivery: "argv" as const
                }
              : { settingSources: ["user" as const, "project" as const, "local" as const] }),
            // Claude Code's own, with Kunkodo's guidance appended, the rule
            // for events included: the only way Claude gets it, in every
            // session, a checker's and a resumed one's too, whether Kunkodo's
            // MCP server connects or not (decision-review 0029). An option of
            // the SDK's, not a setting, so a checker's empty settingSources
            // leave it.
            systemPrompt: { type: "preset", preset: "claude_code", append: kunkodoInstructions },
            spawnClaudeCodeProcess: (command) => {
              agentProcess = startAgentProcess(command, options.sessionId, { keep: hookVariables })
              return asSpawned(agentProcess, sayModes(agentProcess.child.stdout))
            },
            ...(nativeSessionId ? { resume: nativeSessionId } : {}),
            ...(config.model ? { model: config.model } : {}),
            onElicitation: async () => {
              await inOrder(() =>
                Effect.sync(() =>
                  messages.notice(
                    "An MCP server asked you something, and Kunkodo cannot show it yet. It was declined."
                  )
                )
              )
              return { action: "decline" }
            },
            hooks: {
              UserPromptSubmit: [
                {
                  hooks: [
                    async (input) => {
                      if (input.session_id) ids.add(input.session_id)
                      // What it says of the mode is in the output as well.
                      await inOrder(() => Effect.void)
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

    /**
     * Asks the CLI again about a Kunkodo MCP server that was still connecting
     * at its first report, a few times, and says so if it does not connect.
     * Bounded: a CLI that does not answer counts as a server still pending.
     */
    const recheckMcp = Effect.gen(function* () {
      for (let tries = 0; tries < mcpRechecks.times; tries++) {
        yield* Effect.sleep(mcpRechecks.apart)
        const servers = yield* control(
          () => q.mcpServerStatus(),
          "Claude Code did not report its MCP servers."
        ).pipe(Effect.orElseSucceed(() => "silent" as const))
        const reported = servers === "silent" ? "pending" : kunkodoStatus(servers)
        if (reported === "connected" || reported === undefined) return
        if (reported !== "pending") return messages.notice(...mcpNotice(reported))
      }
      messages.notice(...mcpNotice("pending"))
    })

    // ── The config ──────────────────────────────────────────────────────────

    const changed = (next: SessionConfig, nextLater = later) => {
      const before = shown()
      if (next.mode === "plan" && config.mode !== "plan") beforePlan = config.mode
      config = next
      later = nextLater
      const now = shown()
      if (before.mode !== now.mode || before.model !== now.model)
        emit({ type: "config_changed", config: now })
    }
    // Held while a change waits for its answer. No prompt goes out meanwhile.
    const changing = yield* Semaphore.make(1)
    // The same, for the inbox, which must not wait for it.
    let asking = false
    // A mode that the CLI is in and the session must not be in.
    let stray: string | undefined
    // The last mode it confirmed, by the place of that in its output.
    let confirmed: unknown
    let noticed = false
    /** Puts the CLI back into the mode the session has, or fails. */
    const restoreMode = Effect.gen(function* () {
      const { mode } = config
      const switched = switchedTo(stray)
      const answer = isMode(mode)
        ? yield* control(() => q.setPermissionMode(mode), configFailed).pipe(
            Effect.orElseSucceed(() => undefined)
          )
        : undefined
      if (answer === "silent" || answer?.mode !== mode)
        return yield* claudeError(`${switched}, and stayed in it. Its process was ended.`)
      stray = undefined
      if (!noticed) messages.notice(`${switched}. It is back in "${nameOf(mode)}".`)
      // The CLI can have said so several times before it got the request.
      noticed = true
    })
    /** What the CLI says of itself. Runs in the inbox. */
    const learn = Effect.fnUntraced(function* (
      id: unknown,
      said: unknown,
      { model, confirms = false }: { readonly model?: unknown; readonly confirms?: boolean } = {}
    ) {
      if (typeof id === "string" && id && id !== nativeSessionId) {
        nativeSessionId = id
        ids.add(id)
        emit({ type: "native_session_id", nativeSessionId })
      }
      if (isDone()) return
      const mode = modeNamed(said)
      const counts =
        confirms && switching !== undefined && switching.mode === mode && stands(switching)
      if (counts) counted = switching
      // One in which the user is not asked counts once the CLI has confirmed it
      // for a choice that still stands, and not before.
      const allowed = isMode(mode) && (!isUnasked(mode) || mode === config.mode || counts)
      changed({
        ...config,
        ...(allowed ? { mode } : {}),
        ...(typeof model === "string" && model ? { model } : {})
      })
      if (allowed) {
        stray = undefined
        noticed = false
      }
      if (allowed || typeof mode !== "string" || !mode) return
      // A hook of the engineer's can switch to any mode there is, also to one in
      // which the user would not be asked.
      stray = mode
      if (!asking) yield* restoreMode
    })

    // ── Startup ─────────────────────────────────────────────────────────────

    const handshake = yield* Effect.gen(function* () {
      // What the CLI said when it refused, as text, or what it says of itself.
      const answer = yield* Effect.promise(() =>
        q.initializationResult().then(
          (ready) => ({ ready }),
          (error: unknown) => (error instanceof Error ? error.message : "")
        )
      ).pipe(
        Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.succeed("no answer") })
      )
      if (typeof answer !== "string") {
        const ready = yield* Schema.decodeUnknownEffect(Handshake)(answer.ready).pipe(
          Effect.orElseSucceed((): typeof Handshake.Type => ({}))
        )
        const mode = modeNamed(ready.current_permission_mode)
        if (typeof mode === "string" && mode !== permissionMode) {
          // It picks another by itself when it may not be in the one asked for.
          stray = mode
          yield* restoreMode.pipe(
            Effect.mapError((error) =>
              isUnasked(permissionMode) ? claudeError(unavailable(permissionMode)) : error
            )
          )
        }
        return ready
      }
      const { nativeSessionId: id } = options
      if (!id || !(yield* conversationMissing(q, answer))) return yield* startupFailed()
      const transcripts = yield* sdk.findTranscripts(id, options.cwd)
      if (transcripts === 0) return yield* new AgentSessionLost()
      if (transcripts === undefined) return yield* startupFailed()
      return yield* claudeError(
        transcripts === 1
          ? "Claude Code does not find this session's conversation, although its transcript is still there. The file may be damaged."
          : `Claude Code cannot resume this session, because it has ${transcripts} copies of its conversation. Keep only one of them in the projects folder of Claude Code's settings folder.`
      )
    }).pipe(Effect.onError(() => release))
    resuming = handshake.resumes_deferred_tool ?? false
    if (config.model === undefined && namesOpusPlan(handshake.models))
      messages.notice(
        'Kunkodo does not support the model "opusplan" yet',
        "Your Claude Code settings choose it. Claude plans with Opus until its process is next started. From then on, the model that this session shows does everything. Choose a model for this session to decide that yourself."
      )

    // ── Messages ────────────────────────────────────────────────────────────

    const stopTurn = control(() => q.interrupt(), "Could not interrupt Claude Code.").pipe(
      Effect.flatMap((answer) =>
        answer === "silent"
          ? Effect.fail(claudeError("Claude Code did not answer an interrupt."))
          : Effect.void
      )
    )

    /** Whether a result ends this turn. */
    const answers = (current: Turn, result: Schema.JsonObject) => {
      const named = namedIn(result)
      if (named) return named.includes(current.messageId)
      const { origin, queued_turn_count: waiting } = result
      if (object(origin) && origin.kind !== "human") return false
      // Only this turn's prompt can still wait.
      return isOurs(current) && !(typeof waiting === "number" && waiting > 0)
    }

    /** Ends a turn whose prompt is over, unless a result still does. */
    const awaitResult = (current: Turn, state: unknown) => {
      const over =
        typeof state === "string" && Object.hasOwn(overs, state) ? overs[state] : undefined
      if (!over) return Effect.void
      current.over = true
      return Effect.sleep(resultTime).pipe(
        Effect.andThen(
          Effect.promise(() =>
            inOrder(() => Effect.sync(() => (turn === current ? end(over) : undefined)))
          )
        ),
        Effect.forkIn(scope)
      )
    }

    const receive = Effect.fnUntraced(function* (raw: unknown) {
      const m = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(raw).pipe(
        Effect.orElseSucceed(() => undefined)
      )
      if (!m) return yield* Effect.logDebug("Malformed Claude message")
      if (m.type === "kunkodo_mode") {
        if (m.confirmed) confirmed = modeNamed(m.mode)
        return yield* learn(m.session_id, m.mode, { confirms: m.confirmed === true })
      }
      const reportsMode = m.type === "system" && (m.subtype === "init" || m.subtype === "status")
      yield* reportsMode
        ? learn(m.session_id, m.permissionMode, { model: m.model })
        : learn(m.session_id, undefined)
      const lifecycle = m.type === "command_lifecycle"
      if (
        lifecycle ||
        (Array.isArray(m.capabilities) && m.capabilities.includes("msg_lifecycle_v1"))
      )
        tellsPrompts = true
      if (turn) {
        const named = namedIn(m)
        // Another message that the CLI takes up can also join this turn. Only
        // what it then sends says whether it did.
        if (named && !(lifecycle && turn.ours)) turn.ours = named.includes(turn.messageId)
        if (turn.ours) turn.begun = true
        if (turn.ours || (lifecycle && m.command_uuid === turn.messageId)) accept(turn)
        if (lifecycle && m.command_uuid === turn.messageId) yield* awaitResult(turn, m.state)
        // An interrupt that reaches the CLI before the prompt does stops
        // nothing. If a cancelled turn still gets going, interrupt it again.
        const current = turn
        if (current.cancelled && starts(m))
          yield* stopTurn.pipe(
            Effect.catch(ifStill(current)),
            // What ends the turn can come before the answer, so do not wait.
            // But send it now, before the next turn's prompt can go out.
            Effect.forkIn(scope, { startImmediately: true })
          )
      }
      const ours = turn && isOurs(turn)
      if (m.type === "system" && m.subtype === "init" && !mcpReported) {
        mcpReported = true
        const first = kunkodoStatus(m.mcp_servers)
        if (first === "pending") yield* Effect.forkIn(recheckMcp, scope, { startImmediately: true })
        else if (first !== undefined && first !== "connected") messages.notice(...mcpNotice(first))
      }
      switch (m.type) {
        case "system":
          if (reportsMode) return
          if (m.subtype === "permission_denied") {
            if (ours) messages.refused(m)
            return
          }
          // Some have a text for the user, which can name the account.
          return yield* Effect.logDebug("Claude system message", m.subtype)
        case "stream_event":
          if (ours) messages.partial(m)
          return
        case "assistant":
          if (ours) messages.assistant(m)
          return
        case "user":
          if (ours) messages.user(m)
          if (approval) {
            const result = resultOf(m, approval.toolUseID)
            if (object(result)) {
              if (!result.is_error) planned = approval.mode
              Deferred.doneUnsafe(approval.result, Effect.succeed(!result.is_error))
              approval = undefined
            }
          }
          return
        case "result":
          if (turn && answers(turn, m)) end(messages.finish(m, config.model))
          else {
            // So the turn it ended was another. Whose the next one is, the CLI
            // has yet to say, unless this one has begun.
            resuming = false
            if (turn) turn.ours = turn.begun ? true : undefined
          }
          return
        default:
          yield* Effect.logDebug("Claude message", m.type)
      }
    })

    // The stream fails, rather than ends, and the owner closes the scope.
    const fail = Effect.fnUntraced(function* (error: AgentError) {
      if (stopped || closed) return
      stopped = true
      gone.resolve(false)
      end({ type: "turn_ended", stopReason: "error", error: { code: 1, message: error.message } })
      yield* Queue.fail(events, error)
    }, Effect.uninterruptible)
    /** For what went wrong with one turn. It can come when another one runs. */
    const ifStill = (current: Turn) => (error: AgentError) =>
      Effect.suspend(() => (turn === current ? fail(error) : Effect.void))

    // The scope owns query.close(). Do not let the stream finalizer call
    // return() on the SDK iterator before we have looked for descendants.
    const output: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]() {
        const source = q[Symbol.asyncIterator]()
        return {
          next: async () => {
            caughtUp = true
            try {
              return await source.next()
            } finally {
              caughtUp = false
            }
          }
        }
      }
    }
    // Takes the messages from the SDK as they come, whatever waits here.
    yield* Stream.fromAsyncIterable(output, exited).pipe(
      Stream.runForEach((message) =>
        Effect.sync(() => {
          Queue.offerUnsafe(inbox, receive(message))
        })
      ),
      // A rejected iterator and its end both mean that the CLI is gone.
      Effect.andThen(exited()),
      Effect.catch((error) => Queue.fail(inbox, error)),
      Effect.forkScoped
    )
    yield* Stream.fromQueue(inbox).pipe(
      Stream.runForEach((step) => step),
      Effect.catch(fail),
      Effect.forkScoped
    )

    // ── What the session manager asks ───────────────────────────────────────

    /** Judges, in its order, a mode that the CLI went to while it was `asking`. */
    const judge = Effect.suspend(() => {
      asking = false
      return stray !== undefined && !isDone() ? restoreMode : Effect.void
    })
    /**
     * Makes one change, and then takes in everything the CLI has sent so far:
     * that can be older than its answer, or newer.
     */
    const change = Effect.fnUntraced(function* <A>(
      request: () => Promise<A>,
      record: (answer: A) => Effect.Effect<void, AgentError>,
      refused = configFailed
    ) {
      asking = true
      confirmed = undefined
      const answer = yield* Effect.result(control(request, refused))
      const unknown = Result.isSuccess(answer) && answer.success === "silent"
      const recorded =
        !unknown &&
        (yield* Effect.promise(() =>
          inOrder(
            Effect.fnUntraced(function* () {
              if (isDone()) return
              if (Result.isSuccess(answer) && answer.success !== "silent")
                yield* record(answer.success)
              yield* judge
            })
          )
        ))
      if (!recorded) {
        const error = changeUnknown()
        yield* fail(error)
        return yield* error
      }
      // Refused, so nothing has changed.
      if (Result.isFailure(answer)) return yield* answer.failure
    })
    /**
     * Has the CLI switch to a mode that the user chose, and returns whether it
     * has while the choice stood. The one way into every mode: what the CLI
     * confirms is recorded at its place among what it says (`learn`). Fails when
     * it refuses, and then calls `refused` with its words.
     */
    const switchTo = (wanted: Choice, refused: (refusal: string) => void = () => {}) =>
      Effect.suspend(() => {
        switching = wanted
        return change(
          () =>
            q.setPermissionMode(wanted.mode).catch((error: unknown) => {
              refused(error instanceof Error ? error.message : "")
              throw error
            }),
          (answer) =>
            answer && answer.mode === confirmed ? Effect.void : Effect.fail(changeUnknown()),
          unavailable(wanted.mode)
        )
      }).pipe(
        Effect.map(() => counted === wanted),
        Effect.ensuring(
          Effect.sync(() => {
            switching = undefined
          })
        )
      )
    /**
     * Sees to the mode that was chosen with a plan, or to `default` if that does
     * not stand any more. It always asks the CLI, also when the session already
     * shows that mode: what it says of the approval can come after the result.
     */
    const follow = Effect.fnUntraced(function* (chosen: Choice) {
      const wanted: Choice = stands(chosen) ? chosen : { mode: "default" }
      if (yield* Effect.orElseSucceed(switchTo(wanted), () => false)) return
      if (stopped || closed || isDone()) return
      const { mode: instead } = config
      if (instead !== "default") {
        yield* Effect.ignore(switchTo({ mode: "default" }))
        if (stopped || closed || isDone()) return
        // "plan" only means that it has not said yet that it left that.
        const left = instead === "plan"
        if (config.mode !== "default") {
          giveUpOn(wanted.mode)
          return yield* fail(
            left
              ? changeUnknown()
              : claudeError(`${switchedTo(instead)}, and stayed in it. Its process was ended.`)
          )
        }
        if (!left) messages.notice(`${switchedTo(instead)}. It is back in "Ask".`)
      }
      if (stands(wanted) && wanted.mode !== "default")
        messages.notice(
          `${wanted.mode === "bypassPermissions" ? "Full access" : `The mode "${modes[wanted.mode].name}"`} is not available here`,
          `Claude asks before each edit and command instead. ${ruledOut(wanted.mode)}`
        )
    })
    /**
     * Gives the CLI the approval of a plan. Until it has a result, nothing else
     * goes to the CLI, for as long as that takes: the CLI can put the approval's
     * mode in the place of one that it has just confirmed. Then one request sees
     * to the mode, and its answer is what counts.
     */
    const approve = (chosen: Choice, toolUseID: string, give: () => boolean) =>
      Effect.suspend(() => {
        choice = chosen
        approvals++
        // It also takes the place of a mode that waits for the next process.
        changed(config, {})
        return Effect.gen(function* () {
          if (!give()) return
          const result = Deferred.makeUnsafe<boolean>()
          approval = { toolUseID, mode: chosen.mode, result }
          asking = true
          const taken = yield* Deferred.await(result)
          yield* Effect.promise(() => inOrder(() => judge))
          if (!taken) return
          yield* follow(chosen)
          planned = undefined
        }).pipe(
          changing.withPermit,
          Effect.raceFirst(Deferred.await(finished)),
          Effect.ensuring(
            Effect.sync(() => {
              approvals--
            })
          ),
          // Whoever gives the answer does not wait for all this.
          Effect.forkIn(scope, { startImmediately: true }),
          Effect.asVoid
        )
      })

    const startTurn = Effect.fn("ClaudeDriver.startTurn")(function* (next: DriverTurn) {
      const id: string = next.messageId
      if (!uuid(id)) return yield* claudeError("Invalid user message id.")
      const current: Turn = {
        messageId: id,
        cancelled: false,
        over: false,
        ours: undefined,
        begun: false,
        written: yield* Deferred.make<void>(),
        accepted: yield* Deferred.make<void>()
      }
      const content = next.prompt.map((block) => ({
        type: "text" as const,
        text: block.type === "text" ? block.text : block.name + " (" + block.uri + ")"
      }))
      yield* Effect.gen(function* () {
        // What the CLI has said of its mode so far counts too.
        yield* Effect.promise(() => inOrder(() => Effect.void))
        if (stopped || closed) return yield* exited()
        if (turn) return yield* claudeError("A turn is already active.")
        if (retired)
          return yield* claudeError("This session needs a new process for its next turn.")
        turn = current
        context = [context, next.context].filter(Boolean).join("\n")
        Queue.offerUnsafe(prompts, {
          type: "user",
          session_id: nativeSessionId ?? "",
          uuid: id,
          origin: { kind: "human" },
          parent_tool_use_id: null,
          message: { role: "user", content }
        })
      }).pipe(changing.withPermit)
      // A CLI that says nothing of prompts has it once it is written.
      const unsaid = Deferred.await(current.written).pipe(
        Effect.andThen(Effect.sleep(silenceTime)),
        Effect.andThen(Effect.suspend(() => (tellsPrompts ? Effect.never : Effect.void)))
      )
      yield* Deferred.await(current.accepted).pipe(
        Effect.raceFirst(unsaid),
        Effect.timeoutOrElse({
          duration: acceptTime,
          orElse: () =>
            Effect.gen(function* () {
              if (turn !== current) return
              // Either this call fails or the turn ends with an event, never
              // both. The CLI may take the prompt yet, so give the process up.
              turn = undefined
              const error = claudeError("Claude Code did not take the prompt.")
              yield* fail(error)
              return yield* error
            })
        })
      )
    })
    const interrupt = Effect.gen(function* () {
      const current = turn
      if (!current || current.cancelled) return
      // Mark before resolving permissions or sending control. Whichever result
      // wins the race owns the single end event. Never synthesize a second one
      // on the interrupt acknowledgement.
      current.cancelled = true
      permissions.withdraw()
      // A CLI that does not answer, or answers and goes on, cannot be trusted
      // to stop. Give it up.
      yield* stopTurn.pipe(
        Effect.catch((error) =>
          turn === current ? Effect.andThen(fail(error), Effect.fail(error)) : Effect.void
        )
      )
      yield* Effect.sleep(endTime).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            ifStill(current)(claudeError("Claude Code confirmed an interrupt and went on."))
          )
        ),
        Effect.forkIn(scope)
      )
    })
    const setConfig = Effect.fn("ClaudeDriver.setConfig")(function* (next: SessionConfig) {
      yield* validateConfig(next)
      const { model, mode } = next
      // Counts from now on, not only once it is its turn. A change of the model
      // alone comes with the old mode, and is no choice of that.
      const chooses = isMode(mode) && (mode !== shown().mode || model === config.model)
      const wanted: Choice | undefined = chooses ? { mode } : undefined
      const before = choice
      if (wanted) choice = wanted
      const waits = approvals > 0
      let begun = false
      const inTurn = Effect.gen(function* () {
        begun = true
        if (stopped || closed) return yield* exited()
        // Each change is reported as it lands: the next one may fail.
        if (config.model !== model)
          yield* change(
            () => q.setModel(model),
            () => Effect.sync(() => changed({ ...next, mode: config.mode }))
          )
        // A model can rule out the mode that the session had, and the CLI then
        // takes another. That is the answer to a change of the model alone.
        if (!wanted) return
        // After an approval, the mode that is shown can be behind.
        if (!waits) {
          if (shown().mode === mode) return
          if (config.mode === mode) return changed(config, {})
        }
        let refusal = ""
        const refused = (said: string) => {
          refusal = said
        }
        const taken = yield* Effect.result(switchTo(wanted, refused))
        if (Result.isSuccess(taken)) return changed(config, {})
        if (stopped || wanted.mode !== "bypassPermissions" || !lacksFlag(refusal))
          return yield* taken.failure
        // This process was not started for it. The next one is.
        if (!stands(wanted)) return
        changed(config, { mode: wanted.mode })
        if (!retired) emit({ type: "retired" })
        retired = true
        if (isDone()) Deferred.doneUnsafe(finished, Effect.void)
        // The user must not think that the running turn has changed too.
        if (turn)
          messages.notice(
            "The change applies from the next turn",
            "The turn that is running keeps its mode. Cancel it if it should not go on."
          )
      }).pipe(
        // The CLI may have made the change, so nothing more may run in it.
        Effect.onInterrupt(() => (isDone() ? Effect.void : fail(changeUnknown()))),
        changing.withPermit
      )
      const tooLate = Effect.sleep(configWait).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (begun) return Effect.never
            // It was no choice then. The plan's stands again.
            if (choice === wanted) choice = before
            return Effect.fail(approvals > 0 ? stillApproving() : claudeError(configFailed))
          })
        )
      )
      if (!isDone())
        yield* inTurn.pipe(Effect.raceFirst(tooLate), Effect.raceFirst(Deferred.await(finished)))
      if (stopped || closed) return yield* changeUnknown()
      // The next process is opened with it, whatever this one made of it.
      if (isDone()) changed({ ...next, mode: config.mode }, wanted ? { mode: wanted.mode } : later)
      return shown()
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
        checkerMode,
        validateConfig,
        modes: offeredModes,
        listModels: listModels(sdk, (model) => validateConfig({ mode: "default", model })),
        fallbackModels,
        status: sdk.status,
        endLeftovers: sdk.endLeftovers,
        open: open(sdk)
      })
    )
  static readonly layer = ClaudeDriver.layerWith({
    query,
    status,
    findTranscripts,
    endLeftovers: endLeftoversOf(claudeCli, { keep: hookVariables })
  })
}
