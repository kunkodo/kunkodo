import {
  AgentCliMissing,
  AgentCliTooOld,
  type AgentError,
  AgentNotLoggedIn,
  type AgentStatus,
  InvalidConfigOption,
  type SessionConfig,
  type SessionId
} from "@kunkodo/protocol"
import {
  type Cause,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Queue,
  Schema,
  Scope,
  Stream
} from "effect"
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
import {
  codexError,
  type CodexHandlers,
  type CodexRpc,
  exited,
  makeCodexRpc,
  type RpcId
} from "./CodexRpc.ts"
import { NativeIds } from "./NativeIds.ts"

// Only the sandbox and whether Codex may ask differ. No mode runs without a
// sandbox, and who answers is always the user. The engineer's own Codex settings
// still count, as they do in Codex: what their rules, hooks and MCP settings
// allow runs without a request, in every mode, also outside the sandbox. So do
// the rules and hooks of a project they told Codex to trust.
const modes = {
  /** Reads anything, and asks before it changes anything. */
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
/**
 * The modes that allow nothing a mode does not: itself, and the clearly
 * stricter ones. `read-only` and `workspace-never-ask` each allow something
 * that the other does not.
 */
const within: Record<Mode, ReadonlyArray<Mode>> = {
  "read-only": ["read-only"],
  workspace: ["workspace", "read-only", "workspace-never-ask"],
  "workspace-never-ask": ["workspace-never-ask"]
}
const same = (a: SessionConfig, b: SessionConfig) => a.mode === b.mode && a.model === b.model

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
const isTurnOf = Schema.is(Schema.Struct({ turnId: Schema.String }))
const TurnStarted = Schema.Struct({ turn: Schema.Struct({ id: Schema.NonEmptyString }) })
const TurnCompleted = Schema.Struct({ turn: Turn })
const ofThread = Schema.is(Schema.Struct({ threadId: Schema.String }))
const isConfigWarning = Schema.is(Schema.Struct({ summary: Schema.String }))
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
    "Codex's settings on this machine do not keep to this session's mode, so Kunkodo will not run it."
  )

const stuck = () => codexError("Codex could not end the commands of this turn.")

/** Starts an app-server and gets it ready for requests. */
const connect = Effect.fnUntraced(function* (
  cli: CodexCli,
  path: string,
  cwd: string,
  handlers: CodexHandlers,
  onGone: (error: AgentError) => Effect.Effect<void>,
  sessionId?: SessionId
) {
  const scope = yield* Effect.scope
  const { started, end } = yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const starting = cli.start(path, cwd, sessionId)
      const ended = yield* Deferred.make<void>()
      let ending = false
      // Everyone who ends it waits until it has ended, and nobody can be
      // interrupted halfway.
      const stop = Effect.suspend(() => {
        if (ending) return Deferred.await(ended)
        ending = true
        return Effect.ensuring(starting.end, Deferred.succeed(ended, undefined))
      }).pipe(Effect.uninterruptible)
      yield* Scope.addFinalizer(scope, stop)
      return { started: starting, end: stop }
    })
  )
  const rpc = makeCodexRpc(started, handlers)
  yield* Effect.forkIn(Effect.catch(rpc.run, onGone), scope)
  const { codexHome } = yield* rpc
    .request(
      "initialize",
      {
        clientInfo: { name: "kunkodo", title: "Kunkodo", version: "0.0.0" },
        // Only for `thread/backgroundTerminals/clean`.
        capabilities: { experimentalApi: true, requestAttestation: false }
      },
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
  /** What Codex said about a turn while this one had no id yet. */
  readonly early: Array<Effect.Effect<void>>
  /** Completed once the id is known, or will never be. */
  readonly accepted: Deferred.Deferred<void>
  /** Completed once its end has been reported, or it never started. */
  readonly over: Deferred.Deferred<void>
  stopping: Fiber.Fiber<void, AgentError> | undefined
  cancelled: boolean
  /** How Codex ended it. Its commands can still be running. */
  result: TurnEnded | undefined
}

/** A process with the session's thread open. */
interface Connection {
  readonly client: CodexRpc
  readonly end: Effect.Effect<void>
  readonly thread: string
  /** The config that Codex says it has. */
  readonly config: SessionConfig & { readonly mode: Mode }
  readonly workspace: typeof WorkspaceWrite.Type | null | undefined
  readonly requirements: typeof Requirements.Type.requirements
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
    const messages = new CodexMessages(options.cwd, ids, (update) =>
      emit({ type: "update", update })
    )
    /** The config for the next turn. */
    let config: SessionConfig = options.config
    /** The one Codex has. Undefined when it may have taken part of a change. */
    let applied: SessionConfig | undefined
    /** The modes that Codex can be in, from what it was told. */
    let expected: ReadonlyArray<Mode> = [initialMode]
    /** The mode that the process has given approvals in. */
    let processMode: Mode = initialMode
    let turn: RunningTurn | undefined
    let closed = false

    // Of the current process. What an earlier one still says is not heard.
    let current: { rpc?: CodexRpc; threadId: string | undefined } = { threadId: undefined }
    let endProcess: Effect.Effect<void> = Effect.void
    // What Codex said about threads before it was known which one is ours.
    let early: Array<Effect.Effect<void>> = []

    // Never wait for Codex to take an answer while reading what it prints: it
    // may itself be waiting for that to be read.
    const inBackground = <A>(self: Effect.Effect<A>) =>
      Effect.asVoid(Effect.forkIn(self, scope, { startImmediately: true }))
    const approvals = new CodexApprovals(ids, messages, emit, (id, result) =>
      Effect.suspend(() => current.rpc?.respond(id, result) ?? Effect.void)
    )

    const end = Effect.fnUntraced(function* (event: TurnEnded) {
      if (!turn) return
      const { cancelled, accepted, over } = turn
      yield* inBackground(approvals.withdraw())
      messages.endTurn(cancelled || event.stopReason === "cancelled")
      turn = undefined
      emit(cancelled ? { type: "turn_ended", stopReason: "cancelled" } : event)
      yield* Deferred.succeed(accepted, undefined)
      yield* Deferred.succeed(over, undefined)
    })
    /**
     * Gives the session up. The process is ended first: what is then reported
     * as ended or cancelled really is. The stream fails, rather than ends.
     */
    const fail = Effect.fnUntraced(function* (error: AgentError) {
      if (closed) return
      closed = true
      yield* endProcess
      yield* end(
        turn?.result ?? {
          type: "turn_ended",
          stopReason: "error",
          error: { code: 1, message: error.message }
        }
      )
      yield* Queue.fail(events, error)
    })

    const changed = (next: SessionConfig) => {
      if (same(config, next)) return
      config = next
      emit({ type: "config_changed", config })
    }

    /** Ends what the turn left running, and then the turn. */
    const settle = Effect.fnUntraced(function* (client: CodexRpc, threadId: string) {
      // Codex leaves a command running when its turn ends or is interrupted.
      // Nothing in epic 1 can show such a command, or stop it later.
      yield* client.request("thread/backgroundTerminals/clean", { threadId }, Nothing)
      // That only asks. Codex reports a command's end once it has ended.
      while (messages.commandRuns()) yield* Effect.sleep("20 millis")
      if (turn?.result) yield* end(turn.result)
    })
    const finishTurn = (client: CodexRpc, threadId: string) =>
      settle(client, threadId).pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(stuck()) }),
        Effect.catch(() => fail(stuck()))
      )

    /** A notification that is about this session. */
    const handle = Effect.fnUntraced(function* (
      method: string,
      params: Schema.Json,
      from: { readonly rpc: CodexRpc; readonly threadId: string }
    ) {
      switch (method) {
        case "turn/completed": {
          if (!turn || turn.result || !isTurnCompleted(params) || params.turn.id !== turn.id) return
          const { error } = params.turn
          if (error) yield* Effect.logDebug("Codex turn failed", error.message)
          turn.result = messages.finish(params.turn)
          messages.stopCommands(
            turn.cancelled || turn.result.stopReason === "cancelled" ? "cancelled" : "ended"
          )
          yield* inBackground(approvals.withdraw())
          yield* inBackground(finishTurn(from.rpc, from.threadId))
          return
        }
        case "serverRequest/resolved":
          if (isResolved(params)) approvals.resolved(params.requestId)
          return
        case "thread/settings/updated": {
          if (!isSettingsUpdated(params)) return
          const { sandboxPolicy, ...reported } = params.threadSettings
          const mode = modeOf({ ...reported, sandbox: sandboxPolicy })
          if (!mode || !expected.some((allowing) => within[allowing].includes(mode)))
            return yield* fail(overruled())
          // While a change waits for the next turn, this is about the old one.
          if (!applied || !same(applied, config)) return
          changed({ mode, model: reported.model })
          applied = config
          return
        }
      }
      if (isTurnOf(params) && params.turnId !== turn?.id) return
      if (turn && messages.receive(method, params)) return
      yield* Effect.logDebug("Codex notification", method)
    })
    // A turn that is being cancelled still has to hear how that went.
    const crowded = () => Queue.sizeUnsafe(events) > eventLimit && !turn?.cancelled && !closed
    const handlers = (self: typeof current): CodexHandlers => {
      const notification = Effect.fnUntraced(function* (method: string, raw: Schema.Json) {
        while (crowded()) yield* Effect.sleep("20 millis")
        if (current !== self) return
        if (method === "configWarning") {
          // Codex repeats these every time it starts. Once is enough.
          if (options.nativeSessionId || turn || applied) return
          // Codex's text stays here: it can hold anything from the settings.
          if (isConfigWarning(raw)) yield* Effect.logDebug("Codex config warning", raw.summary)
          return messages.notice(
            "warning",
            isConfigWarning(raw) && raw.summary.includes("until the project is trusted")
              ? "Codex ignores this project's own Codex settings until you trust the project in Codex"
              : "Codex has a problem with its settings. Start Codex by itself to see it"
          )
        }
        if (!ofThread(raw)) return yield* Effect.logDebug("Codex notification", method)
        const { threadId, rpc } = self
        if (threadId === undefined || !rpc) return void early.push(notification(method, raw))
        // Codex runs threads of its own, for a reviewer for example. Their
        // turns and messages are not this session's.
        if (raw.threadId !== threadId) return
        const handled = handle(method, ids.json(raw), { rpc, threadId })
        const ofTurn = isTurnOf(raw) || method === "turn/completed"
        if (turn && turn.id === undefined && ofTurn) return void turn.early.push(handled)
        yield* handled
      })
      const request = (id: RpcId, method: string, params: Schema.Json): Effect.Effect<void> =>
        Effect.suspend(() => {
          const ours = ofThread(params) && params.threadId === self.threadId && current === self
          const named = isTurnOf(params) ? params.turnId : undefined
          if (ours && turn && turn.id === undefined && named !== undefined)
            return Effect.sync(() => turn?.early.push(request(id, method, params)))
          const running = ours && turn && !turn.cancelled && !turn.result
          const answer = approvals.receive(id, method, params, {
            ask: Boolean(running && named === turn?.id),
            tell: Boolean(running && (named === undefined || named === turn?.id))
          })
          return inBackground(answer || (self.rpc?.refuse(id) ?? Effect.void))
        })
      return { notification, request }
    }

    /** Starts a process and opens the thread in it, or a new one. */
    const openThread = Effect.fnUntraced(function* (
      wanted: SessionConfig & { readonly mode: Mode },
      resumed: string | undefined
    ) {
      const self: typeof current = { threadId: resumed }
      current = self
      early = []
      expected = [wanted.mode]
      if (resumed) ids.add(resumed)
      const opening = handlers(self)
      const connection = yield* connect(
        cli,
        found.path,
        // Codex takes its folder from the process. Asked for one in
        // `thread/start`, it would add the project to the trusted ones in the
        // engineer's settings. That is for the engineer to decide, in Codex.
        options.cwd,
        opening,
        (error) => Effect.suspend(() => (current === self ? fail(error) : Effect.void)),
        options.sessionId
      ).pipe(
        Effect.catchTag("CodexRefused", () => Effect.fail(codexError("Could not start Codex.")))
      )
      endProcess = connection.end
      const client = (self.rpc = connection.rpc)

      const started = Effect.gen(function* () {
        const { loggedIn } = yield* readLogin(client)
        if (!loggedIn) return yield* new AgentNotLoggedIn({ agent })
        const { approvalPolicy, sandbox } = modes[wanted.mode]
        const shared = {
          approvalPolicy,
          approvalsReviewer: "user",
          sandbox,
          ...(wanted.model ? { model: wanted.model } : {}),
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
        const asked = resumed
          ? client.request(
              "thread/resume",
              { ...shared, threadId: resumed, excludeTurns: true },
              ThreadOpened,
              60
            )
          : client.request("thread/start", shared, ThreadOpened, 60)
        const opened = yield* asked.pipe(
          Effect.catchTag(
            "CodexRefused",
            Effect.fnUntraced(function* ({ message }) {
              yield* Effect.logDebug("Codex did not open the thread", message)
              if (!resumed) return yield* codexError("Could not start a Codex thread.")
              if (
                message === `no rollout found for thread id ${resumed}` &&
                (yield* cli.threadsReadable(connection.codexHome))
              )
                return yield* new AgentSessionLost()
              return yield* codexError(
                / is archived\b/.test(message)
                  ? "This session is archived in Codex. Unarchive it there to go on."
                  : /already has an active writer/.test(message)
                    ? "Another Codex has this session open. Close it there to go on."
                    : "Could not resume the Codex session."
              )
            })
          )
        )
        const mode = modeOf(opened)
        if (!mode || !within[wanted.mode].includes(mode)) return yield* overruled()
        // What "workspace" means on this machine, for a change of mode later:
        // the engineer can allow network access or more folders.
        const { config: own } = yield* client.request(
          "config/read",
          { cwd: options.cwd },
          ConfigRead
        )
        const { requirements } = yield* client.request("configRequirements/read", {}, Requirements)
        return {
          client,
          end: connection.end,
          thread: opened.thread.id,
          config: { mode, model: opened.model },
          workspace: own.sandbox_workspace_write,
          requirements
        } satisfies Connection
      }).pipe(
        Effect.catchTag("CodexRefused", () =>
          Effect.fail(codexError("Could not read Codex's settings."))
        )
      )
      // Do not wait for the scope: the owner may open another one in it.
      const result = yield* started.pipe(Effect.onError(() => connection.end))
      ids.add(result.thread)
      self.threadId = result.thread
      processMode = result.config.mode
      expected = [result.config.mode]
      return result
    })

    let connection: Connection = yield* openThread(
      { ...options.config, mode: initialMode },
      options.nativeSessionId
    )
    // Before its first turn, Codex keeps nothing that could be resumed.
    let announced = options.nativeSessionId !== undefined
    const opened = Effect.suspend(() => {
      changed(connection.config)
      applied = config
      return Effect.forEach(early.splice(0), (said) => said, { discard: true })
    })
    yield* opened

    /**
     * Codex keeps what the user allowed "for this session" as long as its
     * process. So unless a mode allows all that the process's mode did, it
     * needs a fresh process, which goes on with the same thread.
     */
    const refresh = Effect.gen(function* () {
      const { mode } = config
      if (!isMode(mode) || within[mode].includes(processMode)) return
      current = { threadId: undefined }
      yield* connection.end
      connection = yield* openThread({ ...config, mode }, announced ? connection.thread : undefined)
      yield* opened
    }).pipe(
      Effect.catchTags({
        AgentNotLoggedIn: () => Effect.fail(codexError("Codex is not logged in.")),
        AgentSessionLost: () => Effect.fail(codexError("Could not resume the Codex session."))
      }),
      Effect.provideService(Scope.Scope, scope)
    )

    const sandboxPolicy = (type: "readOnly" | "workspaceWrite") => {
      const { workspace } = connection
      return type === "readOnly"
        ? { type, networkAccess: false }
        : {
            type,
            writableRoots: workspace?.writable_roots ?? [],
            networkAccess: workspace?.network_access ?? false,
            excludeTmpdirEnvVar: workspace?.exclude_tmpdir_env_var ?? false,
            excludeSlashTmp: workspace?.exclude_slash_tmp ?? false
          }
    }

    const submit = Effect.fnUntraced(function* (self: RunningTurn, next: DriverTurn) {
      yield* refresh
      const { client, thread } = connection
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
      const wanted = config
      const mode = isMode(wanted.mode) ? wanted.mode : processMode
      const previous = applied
      // Until Codex has accepted the turn, it can have either config.
      expected = [...expected, mode]
      applied = undefined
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
          approvalPolicy: modes[mode].approvalPolicy,
          approvalsReviewer: "user",
          ...(wanted.mode === previous?.mode
            ? {}
            : { sandboxPolicy: sandboxPolicy(modes[mode].type) }),
          ...(wanted.model === previous?.model ? {} : { model: wanted.model })
        },
        TurnStarted
      )
      applied = wanted
      expected = [mode]
      processMode = mode
      if (!announced) {
        announced = true
        emit({ type: "native_session_id", nativeSessionId: thread })
      }
      self.id = started.id
      // In order, and before anything that Codex says from here on: none of
      // this waits for anything.
      for (const said of self.early.splice(0)) yield* said
      yield* Deferred.succeed(self.accepted, undefined)
    })

    const startTurn = Effect.fn("CodexDriver.startTurn")(function* (next: DriverTurn) {
      if (closed) return yield* exited()
      if (turn) return yield* codexError("A turn is already active.")
      const self: RunningTurn = {
        id: undefined,
        early: [],
        accepted: Deferred.makeUnsafe(),
        over: Deferred.makeUnsafe(),
        stopping: undefined,
        cancelled: false,
        result: undefined
      }
      turn = self
      const neverStarted = Effect.gen(function* () {
        if (turn === self) turn = undefined
        // Requests among these are declined: there is no turn they belong to.
        for (const said of self.early.splice(0)) yield* said
        yield* Deferred.succeed(self.accepted, undefined)
        yield* Deferred.succeed(self.over, undefined)
      })
      // In a fiber of the session: a caller that goes away would otherwise
      // leave a turn running whose id nobody knows.
      const submitting = yield* submit(self, next).pipe(
        Effect.catchTag("CodexRefused", ({ message }) =>
          Effect.logDebug("Codex refused the turn", message).pipe(
            Effect.andThen(neverStarted),
            Effect.andThen(Effect.fail(codexError("Codex did not accept the prompt.")))
          )
        ),
        // It may have started the turn all the same. Nobody could tell, so it
        // has no end to report, and the process cannot be used any more.
        Effect.tapError((error) =>
          turn === self && !closed
            ? Effect.gen(function* () {
                closed = true
                yield* endProcess
                yield* neverStarted
                yield* Queue.fail(events, error)
              })
            : Effect.void
        ),
        Effect.forkIn(scope, { startImmediately: true })
      )
      yield* Fiber.join(submitting)
    })

    const stopTurn = Effect.fnUntraced(function* (self: RunningTurn) {
      yield* inBackground(approvals.withdraw())
      yield* Deferred.await(self.accepted)
      const { client, thread } = connection
      const running = () => turn === self && !self.result
      while (running()) {
        // Codex answers when the turn has ended. It refuses while the turn is
        // not quite running yet, and when it has just ended.
        const stopped = yield* client
          .request("turn/interrupt", { threadId: thread, turnId: self.id }, Nothing)
          .pipe(
            Effect.as(true),
            Effect.catchTag("CodexRefused", () => Effect.succeed(false))
          )
        if (stopped) break
        if (running()) yield* Effect.sleep("50 millis")
      }
      yield* Deferred.await(self.over)
    })
    const interrupt = Effect.gen(function* () {
      const self = turn
      if (!self) return
      // Mark it before anything else. Whichever end of the turn comes first is
      // then the only one, and reads "cancelled".
      self.cancelled = true
      self.stopping ??= yield* stopTurn(self).pipe(
        // A Codex that does not stop cannot be trusted to. Give it up.
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail(codexError("Could not interrupt Codex."))
        }),
        Effect.tapError(fail),
        // Goes on if the caller stops waiting for it.
        Effect.forkIn(scope, { startImmediately: true })
      )
      yield* Fiber.join(self.stopping)
    })

    const allowed = (next: Mode) => {
      const { requirements } = connection
      return (
        (requirements?.allowedApprovalPolicies?.includes(modes[next].approvalPolicy) ?? true) &&
        (requirements?.allowedSandboxModes?.includes(modes[next].sandbox) ?? true)
      )
    }
    const setConfig = Effect.fn("CodexDriver.setConfig")(function* (next: SessionConfig) {
      const requested = yield* validateConfig(next)
      if (closed) return yield* exited()
      const model = next.model ?? config.model
      // Where the machine's managed settings rule a mode out, the old one stays.
      changed({
        mode: allowed(requested) ? requested : config.mode,
        ...(model ? { model } : {})
      })
      return config
    })
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        closed = true
        yield* endProcess
        yield* end({ type: "turn_ended", stopReason: "cancelled" })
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
        endLeftovers: cli.endLeftovers,
        open: open(cli)
      })
    )
  static readonly layer = CodexDriver.layerWith(installedCodex)
}
