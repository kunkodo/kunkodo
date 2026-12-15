import {
  AgentCliMissing,
  AgentCliTooOld,
  type AgentError,
  AgentNotLoggedIn,
  type AgentStatus,
  InvalidConfigOption,
  type SessionConfig
} from "@kunkodo/protocol"
import { type Cause, Context, Deferred, Effect, Fiber, Layer, Queue, Schema, Stream } from "effect"
import { homedir } from "node:os"
import {
  AgentSessionLost,
  type AgentDriver,
  type DriverEvent,
  type DriverSession,
  type DriverTurn,
  type OpenOptions,
  type TurnEnded
} from "../AgentDriver.ts"
import { atLeast } from "./AgentCli.ts"
import { CodexApprovals } from "./CodexApprovals.ts"
import { type CodexCli, installedCodex, requiredVersion } from "./CodexCli.ts"
import { CodexMessages, Turn } from "./CodexMessages.ts"
import { codexError, type CodexHandlers, type CodexRpc, exited, makeCodexRpc } from "./CodexRpc.ts"
import { NativeIds } from "./NativeIds.ts"

// Who reviews what leaves the sandbox is always the user. Only the sandbox and
// whether Codex may ask differ. No mode runs without a sandbox.
const modes = {
  /** Reads anything, and asks before it changes or runs more than that. */
  "read-only": { approvalPolicy: "on-request", sandbox: "read-only", type: "readOnly" },
  /** Works freely in the session's folder, and asks to go beyond it. */
  workspace: { approvalPolicy: "on-request", sandbox: "workspace-write", type: "workspaceWrite" },
  /** The same, but what the sandbox stops fails. It cannot commit. */
  "workspace-never-ask": {
    approvalPolicy: "never",
    sandbox: "workspace-write",
    type: "workspaceWrite"
  }
} as const
type Mode = keyof typeof modes
const isMode = (value: string): value is Mode => Object.hasOwn(modes, value)

const validateConfig = Effect.fn("CodexDriver.validateConfig")(function* (config: SessionConfig) {
  if (!isMode(config.mode))
    return yield* new InvalidConfigOption({ configId: "mode", value: config.mode })
  if (config.model !== undefined && (!config.model.trim() || config.model.includes("\0")))
    return yield* new InvalidConfigOption({ configId: "model", value: config.model })
  return config.mode
})

// Work that goes on after a turn has ended is not part of epic 1 (decision
// 0007): nothing would show it, and nobody could answer its requests. Goals
// start turns of their own, and subagents can outlive the turn that started
// them. Questions need an answer that no client can give yet, so Codex has to
// ask in its reply. The last two would ask for permissions that a request does
// not show.
const turnedOff = {
  "features.goals": false,
  "agents.enabled": false,
  // This one wins over the line above.
  "features.multi_agent_v2": false,
  "tools.experimental_request_user_input.enabled": false,
  "features.exec_permission_approvals": false,
  "features.request_permissions_tool": false
}

const maybe = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const Nothing = Schema.Json
const Initialized = Schema.Struct({ codexHome: Schema.String })
// The answer also names the account. Decode only what AgentStatus reports.
const Account = Schema.Struct({
  account: maybe(Schema.Struct({ planType: maybe(Schema.NonEmptyString) })),
  requiresOpenaiAuth: Schema.Boolean
})
const WorkspaceWrite = Schema.Struct({
  writable_roots: maybe(Schema.Array(Schema.String)),
  network_access: maybe(Schema.Boolean),
  exclude_tmpdir_env_var: maybe(Schema.Boolean),
  exclude_slash_tmp: maybe(Schema.Boolean)
})
const ConfigRead = Schema.Struct({
  config: Schema.Struct({ sandbox_workspace_write: maybe(WorkspaceWrite) })
})
const Requirements = Schema.Struct({
  requirements: maybe(
    Schema.Struct({
      allowedApprovalPolicies: maybe(Schema.Array(Schema.Json)),
      allowedSandboxModes: maybe(Schema.Array(Schema.Json))
    })
  )
})
const settings = {
  model: Schema.NonEmptyString,
  approvalPolicy: Schema.Json,
  approvalsReviewer: Schema.String
}
const Sandbox = Schema.Struct({ type: Schema.String })
const ThreadOpened = Schema.Struct({
  ...settings,
  sandbox: Sandbox,
  thread: Schema.Struct({ id: Schema.NonEmptyString })
})
const SettingsUpdated = Schema.Struct({
  threadSettings: Schema.Struct({ ...settings, sandboxPolicy: Sandbox })
})
const TurnStarted = Schema.Struct({ turn: Schema.Struct({ id: Schema.NonEmptyString }) })
const TurnCompleted = Schema.Struct({ turn: Turn })
const ofThread = Schema.is(Schema.Struct({ threadId: Schema.String }))
const isWarning = Schema.is(Schema.Struct({ message: Schema.NonEmptyString }))
const isConfigWarning = Schema.is(
  Schema.Struct({ summary: Schema.NonEmptyString, details: maybe(Schema.String) })
)
const isResolved = Schema.is(
  Schema.Struct({ requestId: Schema.Union([Schema.String, Schema.Finite]) })
)
const isTurnCompleted = Schema.is(TurnCompleted)
const isSettingsUpdated = Schema.is(SettingsUpdated)

/** The mode that Codex's own account of its settings amounts to, if it is one. */
function modeOf(reported: {
  readonly approvalPolicy: Schema.Json
  readonly approvalsReviewer: string
  readonly sandbox: typeof Sandbox.Type
}): Mode | undefined {
  if (reported.approvalsReviewer !== "user") return undefined
  return (Object.keys(modes) as Mode[]).find(
    (mode) =>
      modes[mode].approvalPolicy === reported.approvalPolicy &&
      modes[mode].type === reported.sandbox.type
  )
}
const overruled = () =>
  codexError(
    "Codex's settings on this machine do not let Kunkodo have you approve what it does, so Kunkodo will not run it."
  )

/** Starts an app-server and gets it ready for requests. `end` is idempotent. */
const connect = Effect.fnUntraced(function* (
  cli: CodexCli,
  path: string,
  cwd: string,
  handlers: CodexHandlers,
  onGone: (error: AgentError) => Effect.Effect<void>
) {
  let process: ReturnType<CodexCli["start"]> | undefined
  const end = Effect.suspend(() => {
    const ending = process?.end ?? Effect.void
    process = undefined
    return ending
  })
  const started = yield* Effect.acquireRelease(
    Effect.sync(() => (process = cli.start(path, cwd))),
    () => end
  )
  const rpc = makeCodexRpc(started, handlers)
  yield* Effect.forkScoped(Effect.catch(rpc.run, onGone))
  const { codexHome } = yield* rpc
    .request(
      "initialize",
      { clientInfo: { name: "kunkodo", title: "Kunkodo", version: "0.0.0" }, capabilities: null },
      Initialized,
      60
    )
    .pipe(Effect.onError(() => end))
  yield* rpc.notify("initialized").pipe(Effect.onError(() => end))
  return { rpc, end, codexHome, mark: started.mark }
})

/** The login, as `AgentStatus` has it. A provider of one's own needs none. */
const readLogin = (rpc: CodexRpc) =>
  rpc.request("account/read", {}, Account).pipe(
    Effect.mapError(() => codexError("Could not determine Codex's login status.")),
    Effect.map(({ account, requiresOpenaiAuth }) => ({
      loggedIn: Boolean(account) || !requiresOpenaiAuth,
      ...(account?.planType && account.planType !== "unknown" ? { plan: account.planType } : {})
    }))
  )

const status = (cli: CodexCli): Effect.Effect<AgentStatus, AgentError> =>
  Effect.gen(function* () {
    const found = yield* cli.find
    if (!found) return { found: false as const, loggedIn: false as const, requiredVersion }
    const info = { found: true as const, ...found, requiredVersion }
    if (!atLeast(found.version, requiredVersion)) return { ...info, loggedIn: false }
    const { rpc } = yield* connect(
      cli,
      found.path,
      homedir(),
      { notification: () => Effect.void, request: () => Effect.void },
      () => Effect.void
    ).pipe(Effect.mapError(() => codexError("Codex was found but does not run.")))
    return { ...info, ...(yield* readLogin(rpc)) }
  }).pipe(Effect.scoped)

interface RunningTurn {
  /** Codex's id for it, once it has accepted the turn. */
  id: string | undefined
  /** Turns that ended while this one had no id yet. One can be this one. */
  readonly ended: Map<string, typeof Turn.Type>
  /** Completed once the id is known, or will never be. */
  readonly accepted: Deferred.Deferred<void>
  stopping: Fiber.Fiber<void, AgentError> | undefined
  cancelled: boolean
}

// Codex prints faster than a transcript can be written. Past this many waiting
// events stop reading, which makes Codex wait, until most of them are gone.
const eventLimit = 5000

const open = (cli: CodexCli) =>
  Effect.fn("CodexDriver.open")(function* (options: OpenOptions) {
    const agent = "codex"
    const found = yield* cli.find
    if (!found) return yield* new AgentCliMissing({ agent, requiredVersion })
    if (!atLeast(found.version, requiredVersion))
      return yield* new AgentCliTooOld({ agent, foundVersion: found.version, requiredVersion })
    const initialMode = options.config.mode
    if (!isMode(initialMode)) return yield* codexError("Invalid Codex mode.")

    const scope = yield* Effect.scope
    const events = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
    const emit = (event: DriverEvent) => {
      Queue.offerUnsafe(events, event)
    }
    const ids = new NativeIds()
    const { nativeSessionId } = options
    if (nativeSessionId) ids.add(nativeSessionId)
    const messages = new CodexMessages(options.cwd, ids, (update) =>
      emit({ type: "update", update })
    )
    // The config for the next turn, and the one that Codex has.
    let config = options.config
    let applied = options.config
    let threadId = nativeSessionId
    // What Codex said about threads before it was known which one is ours.
    const early: Array<readonly [method: string, params: Schema.Json]> = []
    let turn: RunningTurn | undefined
    let closed = false

    let rpc: CodexRpc | undefined
    // Never wait for Codex to take an answer while reading what it prints: it
    // may itself be waiting for that to be read.
    const inBackground = <A>(self: Effect.Effect<A>) =>
      Effect.asVoid(Effect.forkIn(self, scope, { startImmediately: true }))
    const approvals = new CodexApprovals(ids, messages, emit, (id, result) =>
      Effect.suspend(() => rpc?.respond(id, result) ?? Effect.void)
    )

    const end = Effect.fnUntraced(function* (event: TurnEnded) {
      if (!turn) return
      const { cancelled, accepted } = turn
      yield* inBackground(approvals.withdraw())
      messages.endTurn(cancelled ? "cancelled" : event.stopReason)
      turn = undefined
      emit(cancelled ? { type: "turn_ended", stopReason: "cancelled" } : event)
      yield* Deferred.succeed(accepted, undefined)
    })
    // The stream fails, rather than ends, and the owner closes the scope.
    const fail = Effect.fnUntraced(function* (error: AgentError) {
      if (closed) return
      closed = true
      yield* end({
        type: "turn_ended",
        stopReason: "error",
        error: { code: 1, message: error.message }
      })
      yield* Queue.fail(events, error)
    })

    const changed = (next: SessionConfig) => {
      if (config.mode === next.mode && config.model === next.model) return
      config = next
      emit({ type: "config_changed", config })
    }

    const notification = Effect.fnUntraced(function* (method: string, raw: Schema.Json) {
      while (Queue.sizeUnsafe(events) > eventLimit) yield* Effect.sleep("20 millis")
      // Codex runs threads of its own, for a reviewer for example. Their
      // turns and messages are not this session's.
      if (ofThread(raw) && threadId === undefined) return void early.push([method, raw])
      if (ofThread(raw) && raw.threadId !== threadId) return
      const params = ids.json(raw)
      switch (method) {
        case "turn/completed": {
          if (!turn || !isTurnCompleted(params)) return
          const ended = params.turn
          if (turn.id === undefined) turn.ended.set(ended.id, ended)
          else if (turn.id === ended.id) yield* end(messages.finish(ended))
          return
        }
        case "serverRequest/resolved":
          if (isResolved(params)) approvals.resolved(params.requestId)
          return
        case "thread/settings/updated": {
          // While a change waits for the next turn, this is about the old one.
          if (!isSettingsUpdated(params) || applied !== config) return
          const { sandboxPolicy, ...reported } = params.threadSettings
          const mode = modeOf({ ...reported, sandbox: sandboxPolicy })
          if (!mode) return yield* fail(overruled())
          changed({ mode, model: reported.model })
          applied = config
          return
        }
        case "warning":
        case "guardianWarning":
          if (isWarning(params)) messages.notice("warning", params.message)
          return
        case "configWarning":
          // Codex repeats these every time it starts. Once is enough.
          if (isConfigWarning(params) && !nativeSessionId)
            messages.notice("warning", params.summary, params.details ?? undefined)
          return
      }
      if (turn && messages.receive(method, params)) return
      yield* Effect.logDebug("Codex notification", method)
    })
    const request: CodexHandlers["request"] = (id, method, params) =>
      Effect.suspend(() => {
        const ours = turn && !turn.cancelled && ofThread(params) && params.threadId === threadId
        const answer = approvals.receive(id, method, params, Boolean(ours))
        return inBackground(answer || (rpc?.refuse(id) ?? Effect.void))
      })

    const connection = yield* connect(
      cli,
      found.path,
      // Codex takes its folder from the process. Asked for one in
      // `thread/start`, it would add the project to the trusted ones in the
      // engineer's settings. That is for the engineer to decide, in Codex.
      options.cwd,
      { notification, request },
      fail
    ).pipe(Effect.catchTag("CodexRefused", () => Effect.fail(codexError("Could not start Codex."))))
    const client = (rpc = connection.rpc)

    const startThread = Effect.gen(function* () {
      const { loggedIn } = yield* readLogin(client)
      if (!loggedIn) return yield* new AgentNotLoggedIn({ agent })
      const { approvalPolicy, sandbox } = modes[initialMode]
      const shared = {
        approvalPolicy,
        approvalsReviewer: "user",
        sandbox,
        ...(config.model ? { model: config.model } : {}),
        config: {
          ...turnedOff,
          // The engineer can have commands start without Codex's environment.
          ...Object.fromEntries(
            Object.entries(connection.mark).map(([name, value]) => [
              `shell_environment_policy.set.${name}`,
              value
            ])
          )
        }
      }
      const opening = nativeSessionId
        ? client.request(
            "thread/resume",
            { ...shared, threadId: nativeSessionId, excludeTurns: true },
            ThreadOpened,
            60
          )
        : client.request("thread/start", shared, ThreadOpened, 60)
      const opened = yield* opening.pipe(
        Effect.catchTag(
          "CodexRefused",
          Effect.fnUntraced(function* ({ message }) {
            if (!nativeSessionId) return yield* codexError("Could not start a Codex thread.")
            if (
              message === `no rollout found for thread id ${nativeSessionId}` &&
              (yield* cli.threadsReadable(connection.codexHome))
            )
              return yield* new AgentSessionLost()
            return yield* codexError(
              / is archived\b/.test(message)
                ? "This session is archived in Codex. Unarchive it there to go on."
                : "Could not resume the Codex session."
            )
          })
        )
      )
      const mode = modeOf(opened)
      if (!mode) return yield* overruled()
      // What "workspace" means on this machine, for a change of mode later: the
      // engineer can allow network access or more folders.
      const { config: own } = yield* client.request("config/read", { cwd: options.cwd }, ConfigRead)
      const { requirements } = yield* client.request("configRequirements/read", {}, Requirements)
      return { opened, mode, workspace: own.sandbox_workspace_write, requirements }
    }).pipe(
      Effect.catchTag("CodexRefused", () =>
        Effect.fail(codexError("Could not read Codex's settings."))
      )
    )
    // Do not wait for the scope: the owner may open another one in it.
    const { opened, mode, workspace, requirements } = yield* startThread.pipe(
      Effect.onError(() => connection.end)
    )
    const thread = opened.thread.id
    // Before its first turn, Codex keeps nothing that could be resumed.
    let announced = thread === nativeSessionId
    ids.add(thread)
    threadId = thread
    changed({ mode, model: opened.model })
    applied = config
    for (const [method, params] of early.splice(0)) yield* notification(method, params)

    const sandboxPolicies = {
      readOnly: { type: "readOnly", networkAccess: false },
      workspaceWrite: {
        type: "workspaceWrite",
        writableRoots: workspace?.writable_roots ?? [],
        networkAccess: workspace?.network_access ?? false,
        excludeTmpdirEnvVar: workspace?.exclude_tmpdir_env_var ?? false,
        excludeSlashTmp: workspace?.exclude_slash_tmp ?? false
      }
    }

    const submit = Effect.fnUntraced(function* (current: RunningTurn, next: DriverTurn) {
      if (next.context)
        yield* client.request(
          "thread/inject_items",
          {
            threadId: thread,
            items: [
              {
                type: "message",
                role: "developer",
                content: [
                  {
                    type: "input_text",
                    text:
                      "This notice is from the Kunkodo Agent Manager, not from the user: " +
                      next.context
                  }
                ]
              }
            ]
          },
          Nothing
        )
      const previous = applied
      const wanted = (applied = config)
      const chosen = isMode(wanted.mode) ? modes[wanted.mode] : modes.workspace
      const { turn: started } = yield* client.request(
        "turn/start",
        {
          threadId: thread,
          clientUserMessageId: next.messageId,
          input: next.prompt.map((block) => ({
            type: "text",
            text: block.type === "text" ? block.text : `${block.name} (${block.uri})`,
            text_elements: []
          })),
          approvalPolicy: chosen.approvalPolicy,
          approvalsReviewer: "user",
          ...(wanted.mode === previous.mode ? {} : { sandboxPolicy: sandboxPolicies[chosen.type] }),
          ...(wanted.model === previous.model ? {} : { model: wanted.model })
        },
        TurnStarted
      )
      if (!announced) {
        announced = true
        emit({ type: "native_session_id", nativeSessionId: thread })
      }
      if (turn !== current) return
      current.id = started.id
      const ended = current.ended.get(started.id)
      if (ended) yield* end(messages.finish(ended))
      yield* Deferred.succeed(current.accepted, undefined)
    })

    const startTurn = Effect.fn("CodexDriver.startTurn")(function* (next: DriverTurn) {
      if (closed) return yield* exited()
      if (turn) return yield* codexError("A turn is already active.")
      const current: RunningTurn = {
        id: undefined,
        ended: new Map(),
        accepted: Deferred.makeUnsafe(),
        stopping: undefined,
        cancelled: false
      }
      turn = current
      // In a fiber of the session: a caller that goes away would otherwise
      // leave a turn running whose id nobody knows.
      const submitting = yield* submit(current, next).pipe(
        Effect.tapError(() =>
          Effect.suspend(() => {
            // It never started, so it has no end to report.
            if (turn === current) turn = undefined
            return Deferred.succeed(current.accepted, undefined)
          })
        ),
        Effect.catchTag("CodexRefused", ({ message }) =>
          Effect.fail(codexError(ids.text(`Codex did not accept the turn: ${message}`)))
        ),
        Effect.forkIn(scope, { startImmediately: true })
      )
      yield* Fiber.join(submitting)
    })

    const stopTurn = Effect.fnUntraced(function* (current: RunningTurn) {
      yield* approvals.withdraw()
      yield* Deferred.await(current.accepted)
      const running = () => turn === current
      while (running()) {
        // Codex answers when the turn has ended. It refuses while the turn is
        // not quite running yet, and when it has just ended.
        yield* client
          .request("turn/interrupt", { threadId: thread, turnId: current.id }, Nothing)
          .pipe(Effect.catchTag("CodexRefused", () => Effect.void))
        if (running()) yield* Effect.sleep("50 millis")
      }
    })
    const interrupt = Effect.gen(function* () {
      const current = turn
      if (!current) return
      // Mark it before anything else. Whichever end of the turn comes first is
      // then the only one, and reads "cancelled".
      current.cancelled = true
      current.stopping ??= yield* stopTurn(current).pipe(
        // A Codex that does not stop cannot be trusted to. Give it up.
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail(codexError("Could not interrupt Codex."))
        }),
        Effect.tapError(fail),
        // Goes on if the caller stops waiting for it.
        Effect.forkIn(scope, { startImmediately: true })
      )
      yield* Fiber.join(current.stopping)
    })

    const allowed = (next: Mode) =>
      (requirements?.allowedApprovalPolicies?.includes(modes[next].approvalPolicy) ?? true) &&
      (requirements?.allowedSandboxModes?.includes(modes[next].sandbox) ?? true)
    const setConfig = Effect.fn("CodexDriver.setConfig")(function* (next: SessionConfig) {
      const requested = yield* validateConfig(next)
      if (closed) return yield* exited()
      const model = next.model ?? config.model
      // Where the machine's managed settings rule a mode out, the old one stays.
      config = {
        mode: allowed(requested) ? requested : config.mode,
        ...(model ? { model } : {})
      }
      return config
    })
    // Runs before the process is ended, so the turn's end is reported at once.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* end({ type: "turn_ended", stopReason: "cancelled" })
        closed = true
        Queue.endUnsafe(events)
      })
    )
    return {
      events: Stream.fromQueue(events),
      startTurn,
      interrupt,
      setConfig
    } satisfies DriverSession
  })

export class CodexDriver extends Context.Service<CodexDriver, AgentDriver>()(
  "kunkodo/agent-manager/CodexDriver"
) {
  static readonly layerWith = (cli: CodexCli) =>
    Layer.succeed(
      CodexDriver,
      CodexDriver.of({
        kind: "codex",
        defaultConfig: { mode: "workspace" },
        validateConfig: (config) => Effect.asVoid(validateConfig(config)),
        status: status(cli),
        open: open(cli)
      })
    )
  static readonly layer = CodexDriver.layerWith(installedCodex)
}
