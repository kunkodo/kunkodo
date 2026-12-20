import {
  AgentCliMissing,
  AgentCliTooOld,
  type AgentError,
  type AgentMode,
  type AgentModel,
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
import { offeredModel } from "./AgentModels.ts"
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
import { dirname, join, resolve } from "node:path"
import { codexMcpConfig, eventTrustRule, kunkodoInstructions, kunkodoServer } from "../AgentMcp.ts"

// Only the sandbox, whether Codex may ask and who answers differ. The engineer's
// own Codex settings still count, as they do in Codex: what their rules, hooks
// and MCP settings allow runs without a request, in every mode, also outside the
// sandbox. So do the rules and hooks of a project they told Codex to trust.
const modes = {
  /** Reads anything, and asks before it changes anything. */
  "read-only": {
    approvalPolicy: "on-request",
    reviewer: "user",
    sandbox: "read-only",
    type: "readOnly"
  },
  /**
   * Reads anything, and never asks: what the sandbox stops fails. A checker
   * session's mode (decision-review 0003).
   */
  "read-only-never-ask": {
    approvalPolicy: "never",
    reviewer: "user",
    sandbox: "read-only",
    type: "readOnly"
  },
  /** Works freely in the session's folder, and asks to go beyond it. */
  workspace: {
    approvalPolicy: "on-request",
    reviewer: "user",
    sandbox: "workspace-write",
    type: "workspaceWrite"
  },
  /** The same, but what the sandbox stops fails. It cannot commit. */
  "workspace-never-ask": {
    approvalPolicy: "never",
    reviewer: "user",
    sandbox: "workspace-write",
    type: "workspaceWrite"
  },
  /** The same, but Codex's automatic reviewer answers what it asks. */
  auto: {
    approvalPolicy: "on-request",
    reviewer: "auto_review",
    sandbox: "workspace-write",
    type: "workspaceWrite"
  },
  /** No sandbox, and nobody is asked. */
  "full-access": {
    approvalPolicy: "never",
    reviewer: "user",
    sandbox: "danger-full-access",
    type: "dangerFullAccess"
  }
} as const
type Mode = keyof typeof modes
const isMode = (value: string): value is Mode => Object.hasOwn(modes, value)
/**
 * The modes that allow nothing a mode does not: itself, and the clearly
 * stricter ones. `read-only` and `workspace-never-ask` each allow something
 * that the other does not. `workspace` is stricter than `auto`: what goes beyond
 * the sandbox is the user's own decision there. `auto` is not an option for
 * `full-access`: whoever chose that has not chosen the reviewer.
 */
const within: Record<Mode, ReadonlyArray<Mode>> = {
  "read-only": ["read-only", "read-only-never-ask"],
  "read-only-never-ask": ["read-only-never-ask"],
  "workspace-never-ask": ["workspace-never-ask", "read-only-never-ask"],
  workspace: ["workspace", "read-only", "workspace-never-ask", "read-only-never-ask"],
  auto: ["auto", "workspace", "read-only", "workspace-never-ask", "read-only-never-ask"],
  "full-access": [
    "full-access",
    "workspace",
    "read-only",
    "workspace-never-ask",
    "read-only-never-ask"
  ]
}
/** A checker session's mode, which never asks and changes nothing. */
const checkerMode: Mode = "read-only-never-ask"
const standardMode: Mode = "workspace"
// No description promises that the engineer is asked, or that the sandbox is
// only the session's folder: in every mode their own Codex rules, hooks, MCP
// settings and trusted projects can allow a call in their place, and their
// settings can widen the sandbox (decision 0018).
const shown: Record<Mode, Pick<AgentMode, "name" | "description">> = {
  "read-only": {
    name: "Read only",
    description:
      "Reads, and asks you before it changes anything. Your own Codex rules, hooks and trusted projects can still allow a change without asking."
  },
  "read-only-never-ask": {
    name: "Read only, never ask",
    description:
      "Reads without permission prompts. What the sandbox stops fails. What your own Codex settings allow still runs."
  },
  workspace: {
    name: "Workspace",
    description:
      "Works in the session's folder, and asks you to go beyond it. Your own Codex settings can widen that sandbox, or allow more without asking."
  },
  "workspace-never-ask": {
    name: "Workspace, never ask",
    description:
      "Works in the session's folder without permission prompts. What the sandbox stops fails, usually a commit too. What your own Codex settings allow still runs."
  },
  auto: {
    name: "Auto",
    description:
      "As Workspace, but Codex's automatic reviewer answers permission requests in your place."
  },
  "full-access": {
    name: "Full access",
    description: "No sandbox, and no permission prompts."
  }
}
/** What a client shows of each mode. One loosens if the standard mode does not allow all of it. */
const offeredModes = (Object.keys(modes) as Mode[]).map((id): AgentMode => ({
  id,
  ...shown[id],
  loosens: !within[standardMode].includes(id)
}))
const same = (a: SessionConfig, b: SessionConfig) => a.mode === b.mode && a.model === b.model

/** Text for the model that is not the user's: a developer message in the thread. */
const developer = (text: string) => ({
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text }]
})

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
// them. The last two would ask for permissions that a request does not show.
const turnedOff = {
  "features.goals": false,
  "agents.enabled": false,
  // This one wins over the line above.
  "features.multi_agent_v2": false,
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
/** What could let a checker's thread change something, as Codex reports it. */
const OwnExtensions = Schema.Struct({
  config: Schema.Struct({ mcp_servers: maybe(Schema.Record(Schema.String, Schema.Json)) }),
  // Each config layer that Codex reads, which can have rules beside it.
  layers: maybe(
    Schema.Array(
      Schema.Struct({
        name: Schema.Struct({
          type: Schema.String,
          file: Schema.optionalKey(Schema.String),
          dotCodexFolder: Schema.optionalKey(Schema.String)
        }),
        disabledReason: maybe(Schema.String)
      })
    )
  )
})

/** Where Codex keeps the system's rules, whether or not it reports that layer. */
const systemRules = "/etc/codex/rules"

/**
 * Every folder that Codex 0.177.4 can load execpolicy rules from for a thread
 * in `cwd`: beside each config layer it reads (the system's, the user's in its
 * home, a managed file's, its packaged defaults', each project's `.codex`),
 * and, whether reported or not, its home's, the system's and `.codex/rules`
 * in the folder and above it.
 */
const rulesCandidates = (
  codexHome: string,
  cwd: string,
  layers: (typeof OwnExtensions.Type)["layers"]
): ReadonlyArray<string> => {
  const found = new Set([join(codexHome, "rules"), systemRules])
  for (let at = resolve(cwd); ; at = dirname(at)) {
    found.add(join(at, ".codex", "rules"))
    if (dirname(at) === at) break
  }
  for (const { name, disabledReason } of layers ?? []) {
    if (disabledReason) continue
    if (name.dotCodexFolder !== undefined) found.add(join(name.dotCodexFolder, "rules"))
    else if (name.file !== undefined) found.add(join(dirname(name.file), "rules"))
  }
  return [...found]
}

/**
 * Codex's own way for a checker's thread to change something, which Kunkodo
 * cannot turn off for one thread (decision-review 0012): it does not start.
 */
const notIsolated = (what: string) =>
  codexError(
    `${what}, and Kunkodo cannot turn them off for one thread, so a Codex checker could change something. Choose Claude for the checker in Settings, or remove them.`
  )
const Requirements = Schema.Struct({
  requirements: maybe(
    Schema.Struct({
      allowedApprovalPolicies: maybe(Schema.Array(Schema.Json)),
      // Only for clients that take the experimental API, so it can go away.
      // Then Codex itself still says which reviewer it took.
      allowedApprovalsReviewers: maybe(Schema.Array(Schema.Json)),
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
/**
 * The startup states from Codex 0.177.4's app-server schema.
 */
const isKunkodoStartup = Schema.is(
  Schema.Struct({
    name: Schema.Literal(kunkodoServer),
    status: Schema.Literals(["starting", "ready", "failed", "cancelled"])
  })
)
const isResolved = Schema.is(
  Schema.Struct({ requestId: Schema.Union([Schema.String, Schema.Finite]) })
)
const isTurnCompleted = Schema.is(TurnCompleted)
const isFailedCall = Schema.is(
  Schema.Struct({
    item: Schema.Struct({ id: Schema.String, error: Schema.Struct({ message: Schema.String }) })
  })
)
const isSettingsUpdated = Schema.is(SettingsUpdated)

/** The mode that Codex's own account of its settings amounts to, if it is one. */
function modeOf(reported: {
  readonly approvalPolicy: Schema.Json
  readonly approvalsReviewer: string
  readonly sandbox: typeof Sandbox.Type
}): Mode | undefined {
  return (Object.keys(modes) as Mode[]).find(
    (mode) =>
      modes[mode].approvalPolicy === reported.approvalPolicy &&
      modes[mode].reviewer === reported.approvalsReviewer &&
      modes[mode].type === reported.sandbox.type
  )
}
const overruled = () =>
  codexError(
    "Codex's settings on this machine do not keep to this session's mode, so Kunkodo will not run it."
  )

const stuck = () => codexError("Codex could not end the commands of this turn.")
const retiredError = () => codexError("This session needs a new process for its next turn.")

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

// One page of `model/list`, and one model in it: the catalogue of Codex's own
// picker. Decode only what is shown (`offeredModel`).
const ModelPage = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  nextCursor: maybe(Schema.String)
})
const ListedModel = Schema.Struct({
  model: Schema.NonEmptyString,
  displayName: maybe(Schema.String),
  description: maybe(Schema.String),
  isDefault: maybe(Schema.Boolean)
})
// Far more than Codex has models. A list that does not end is not followed.
const modelPages = 20

/**
 * Asks the installed Codex which models it offers: what its own picker shows
 * for these settings. As `status` does, it starts an app-server for this alone,
 * without a thread, and ends it.
 *
 * The login is not looked at first, as it is for Claude Code, whose driver
 * starts no CLI that is logged out. Here that would cost one more request, and
 * decide nothing: if Codex lists its models without a login, they are as good,
 * and if it refuses, that fails here like any other refusal.
 */
const listModels = (cli: CodexCli): Effect.Effect<ReadonlyArray<AgentModel>, AgentError> =>
  Effect.gen(function* () {
    const found = yield* cli.find
    if (!found || !atLeast(found.version, requiredVersion)) {
      return yield* codexError(
        "Codex cannot be asked for its models: it is not installed or too old."
      )
    }
    const { rpc } = yield* connect(
      cli,
      found.path,
      homedir(),
      { notification: () => Effect.void, request: () => Effect.void },
      () => Effect.void
    )
    const offered: AgentModel[] = []
    let cursor: string | undefined
    for (let page = 0; page < modelPages; page++) {
      const { data, nextCursor } = yield* rpc.request(
        "model/list",
        cursor === undefined ? {} : { cursor },
        ModelPage
      )
      for (const entry of data) {
        // An entry that cannot be read is passed over, and so is a model that
        // a session would refuse.
        const listed = yield* Schema.decodeUnknownEffect(ListedModel)(entry).pipe(
          Effect.tap(({ model }) => validateConfig({ mode: standardMode, model })),
          Effect.catchTags({
            SchemaError: () => Effect.undefined,
            InvalidConfigOption: () => Effect.undefined
          })
        )
        if (listed === undefined || offered.some(({ id }) => id === listed.model)) continue
        offered.push(offeredModel({ id: listed.model, ...listed }))
      }
      if (!nextCursor) break
      cursor = nextCursor
    }
    return offered
  }).pipe(
    Effect.catchTag("CodexRefused", () =>
      Effect.fail(codexError("Codex did not say which models it offers."))
    ),
    Effect.scoped
  )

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
  /** What it runs with, whatever the session's config has become since. */
  config: SessionConfig
  /** How Codex ended it. Its commands can still be running. */
  result: TurnEnded | undefined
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
    const initialMode = options.checker ? checkerMode : options.config.mode
    if (!isMode(initialMode)) return yield* codexError("Invalid Codex mode.")

    const scope = yield* Effect.scope
    const events = yield* Queue.unbounded<DriverEvent, AgentError | Cause.Done>()
    const emit = (event: DriverEvent) => {
      Queue.offerUnsafe(events, event)
    }
    const ids = new NativeIds()
    const messages = new CodexMessages(
      options.cwd,
      ids,
      (update) => emit({ type: "update", update }),
      // What the running turn was given, whatever the user has chosen since.
      () => turn?.config.mode === "auto"
    )
    /** The config for the next turn. */
    let config: SessionConfig = { ...options.config, mode: initialMode }
    /** The one Codex has. Undefined when it may have taken part of a change. */
    let applied: SessionConfig | undefined
    /** The loosest mode that Codex can be in, from what it was told and has said. */
    let limit: Mode = initialMode
    /** The loosest mode that the process can have been given approvals in. */
    let processMode: Mode = initialMode
    let turn: RunningTurn | undefined
    /** The session can be used. Before that, `open` has not returned. */
    let ready = false
    let retired = false
    let closed = false
    /** Why the session was given up. */
    let failure: AgentError | undefined
    let client: CodexRpc | undefined
    let endProcess: Effect.Effect<void> = Effect.void
    let threadId = options.nativeSessionId
    if (threadId) ids.add(threadId)
    // What Codex said about threads before it was known which one is ours.
    const early: Array<Effect.Effect<void>> = []
    // What Codex said about its settings as it started.
    const warnings: string[] = []
    let mcpReady = false
    /** Whether this process has been given the rule for events. */
    let trustTold = false
    let mcpWarned = false
    const warnMcp = (description: string) => {
      if (mcpWarned || closed) return
      mcpWarned = true
      messages.notice("warning", "Kunkodo's tools are not available to Codex", description)
    }

    // Never wait for Codex to take an answer while reading what it prints: it
    // may itself be waiting for that to be read.
    const inBackground = <A>(self: Effect.Effect<A>) =>
      Effect.asVoid(Effect.forkIn(self, scope, { startImmediately: true }))
    const approvals = new CodexApprovals(ids, messages, emit, (id, result) =>
      Effect.suspend(() => client?.respond(id, result) ?? Effect.void)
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
    const retire = () => {
      if (retired) return
      retired = true
      emit({ type: "retired" })
    }
    /**
     * Gives the session up. The process is ended first: what is then reported
     * as ended or cancelled really is. The stream fails, rather than ends.
     */
    const fail = Effect.fnUntraced(function* (error: AgentError) {
      if (closed) return
      closed = true
      failure = error
      // At once, also when a turn has just ended: the manager could otherwise hand
      // out the next prompt before it hears that the stream has failed.
      if (ready) retire()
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

    /**
     * Codex keeps what the user allowed "for this session" as long as its
     * process. So a mode that does not allow all that the process's mode did
     * needs a fresh one, which the owner opens on the same thread.
     */
    const retireIfStricter = () => {
      const { mode } = config
      if (!ready || !isMode(mode) || within[mode].includes(processMode)) return
      retire()
    }
    const changed = (next: SessionConfig) => {
      if (same(config, next)) return
      config = next
      emit({ type: "config_changed", config })
      retireIfStricter()
    }
    /**
     * Takes over the settings that Codex says it has. Returns false when they
     * allow more than they may: then the session has to be given up.
     */
    const adopt = (mode: Mode | undefined, model: string) => {
      if (!mode || !within[limit].includes(mode)) return false
      limit = mode
      if (!ready) processMode = mode
      const before = applied ?? config
      applied = { mode, model }
      if (turn) turn.config = applied
      // What the user has changed since waits for the next turn, and stays.
      const nextModel = config.model === before.model ? model : config.model
      changed({
        mode: config.mode === before.mode ? mode : config.mode,
        ...(nextModel ? { model: nextModel } : {})
      })
      return true
    }

    /** Ends what the turn left running, and then the turn. */
    const finishTurn = (self: RunningTurn, rpc: CodexRpc) =>
      Effect.gen(function* () {
        // Codex leaves a command running when its turn ends or is interrupted.
        // Nothing in epic 1 can show such a command, or stop it later.
        yield* rpc.request("thread/backgroundTerminals/clean", { threadId }, Nothing)
        // That only asks. Codex reports a command's end once it has ended.
        while (messages.commandRuns()) yield* Effect.sleep("20 millis")
        // One that is given up meanwhile ends its turn once the process is gone.
        if (turn === self && self.result && !closed) yield* end(self.result)
      }).pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(stuck()) }),
        Effect.catch(() => (turn === self ? fail(stuck()) : Effect.void))
      )

    /** A notification that is about this session. */
    const handle = Effect.fnUntraced(function* (
      method: string,
      params: Schema.Json,
      rpc: CodexRpc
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
          yield* inBackground(finishTurn(turn, rpc))
          return
        }
        case "serverRequest/resolved":
          if (isResolved(params)) approvals.resolved(params.requestId)
          return
        case "thread/settings/updated": {
          // What cannot be read cannot show that the limits still hold.
          if (!isSettingsUpdated(params)) return yield* fail(overruled())
          const { sandboxPolicy, ...reported } = params.threadSettings
          if (!adopt(modeOf({ ...reported, sandbox: sandboxPolicy }), reported.model))
            yield* fail(overruled())
          return
        }
      }
      if (isTurnOf(params) && params.turnId !== turn?.id) return
      if (method === "item/completed" && isFailedCall(params))
        yield* Effect.logDebug("Codex tool call failed", params.item.error.message)
      if (turn && messages.receive(method, params)) return
      yield* Effect.logDebug("Codex notification", method)
    })
    // A turn that is being cancelled still has to hear how that went.
    const crowded = () => Queue.sizeUnsafe(events) > eventLimit && !turn?.cancelled && !closed
    const notification = Effect.fnUntraced(function* (method: string, raw: Schema.Json) {
      while (crowded()) yield* Effect.sleep("20 millis")
      if (method === "configWarning") {
        if (ready) return
        // Codex's text stays here: it can hold anything from the settings.
        if (isConfigWarning(raw)) yield* Effect.logDebug("Codex config warning", raw.summary)
        warnings.push(
          isConfigWarning(raw) && raw.summary.includes("until the project is trusted")
            ? "Codex ignores this project's own Codex settings until you trust the project in Codex"
            : "Codex has a problem with its settings. Start Codex by itself to see it"
        )
        return
      }
      if (method === "mcpServer/startupStatus/updated") {
        // Of this process's own config, whichever thread it names, if any.
        if (isKunkodoStartup(raw)) {
          if (raw.status === "ready") mcpReady = true
          if (raw.status === "failed" || raw.status === "cancelled")
            warnMcp(
              "Codex could not start the Agent Manager's MCP server. Its workstream tools may be missing."
            )
        }
        return
      }
      if (!ofThread(raw)) return yield* Effect.logDebug("Codex notification", method)
      if (threadId === undefined || !client) return void early.push(notification(method, raw))
      // Codex runs threads of its own, for a reviewer for example. Their
      // turns and messages are not this session's.
      if (raw.threadId !== threadId) return
      // A withdrawal has no turn id, but can follow a request before turn/start
      // replies. Keep the two in order and match the original RPC id.
      const resolved = method === "serverRequest/resolved"
      const handled = handle(method, resolved ? raw : ids.json(raw), client)
      const ofTurn = isTurnOf(raw) || method === "turn/completed" || resolved
      if (turn && turn.id === undefined && ofTurn) return void turn.early.push(handled)
      yield* handled
    })
    const request = (id: RpcId, method: string, params: Schema.Json): Effect.Effect<void> =>
      Effect.suspend(() => {
        const ours = ofThread(params) && params.threadId === threadId
        const named = isTurnOf(params) ? params.turnId : undefined
        if (ours && turn && turn.id === undefined && named !== undefined)
          return Effect.sync(() => turn?.early.push(request(id, method, params)))
        const running = ours && turn && !turn.cancelled && !turn.result
        const answer = approvals.receive(id, method, params, {
          // Nothing of a checker's ever reaches the engineer.
          ask: Boolean(running && named === turn?.id && !options.checker),
          tell: Boolean(running && (named === undefined || named === turn?.id))
        })
        return inBackground(answer || (client?.refuse(id) ?? Effect.void))
      })

    const connection = yield* connect(
      cli,
      found.path,
      // Codex takes its folder from the process. Asked for one in
      // `thread/start`, it would add the project to the trusted ones in the
      // engineer's settings. That is for the engineer to decide, in Codex.
      options.cwd,
      { notification, request },
      fail,
      options.sessionId
    ).pipe(Effect.catchTag("CodexRefused", () => Effect.fail(codexError("Could not start Codex."))))
    endProcess = connection.end
    const rpc = (client = connection.rpc)

    const { thread, workspace, requirements } = yield* Effect.gen(function* () {
      const { loggedIn } = yield* readLogin(rpc)
      if (!loggedIn) return yield* new AgentNotLoggedIn({ agent })
      const { approvalPolicy, reviewer: approvalsReviewer, sandbox } = modes[initialMode]
      // A checker has Kunkodo's MCP server alone, and no rules or plugins of
      // the engineer's that could let it change something (decision-review 0012).
      const isolation: Record<string, unknown> = {}
      if (options.checker) {
        const { config: own, layers } = yield* rpc.request(
          "config/read",
          { cwd: options.cwd, includeLayers: true },
          OwnExtensions
        )
        const rules = yield* cli.rulesFolders(
          rulesCandidates(connection.codexHome, options.cwd, layers)
        )
        if (rules.length > 0)
          return yield* notIsolated(`Codex has execpolicy rules in ${rules.join(", ")}`)
        // Hooks, and plugins with the MCP servers and hooks they bring, are off
        // for the thread; Codex honours both, on resume too.
        isolation["features.hooks"] = false
        isolation["features.plugins"] = false
        for (const name of Object.keys(own.mcp_servers ?? {})) {
          if (name === kunkodoServer) continue
          // A name that a dotted key cannot spell cannot be turned off.
          if (!/^[A-Za-z0-9_-]+$/.test(name))
            return yield* notIsolated(`Codex has an MCP server named "${name}"`)
          isolation[`mcp_servers.${name}.enabled`] = false
        }
      }
      const shared = {
        approvalPolicy,
        approvalsReviewer,
        sandbox,
        ...(options.config.model ? { model: options.config.model } : {}),
        config: {
          ...turnedOff,
          // Kunkodo's modes control permissions. Codex's collaboration mode
          // stays Default, where questions need this opt-in. The tool itself
          // is on by default; an engineer who turned it off keeps it off. The
          // feature is still under development in Codex 0.177.4: check it,
          // with the live question test, when Codex has a new version.
          // A checker asks the engineer nothing.
          "features.default_mode_request_user_input": !options.checker,
          // Kunkodo's MCP server for this thread, beside the engineer's own.
          ...codexMcpConfig(options.kunkodo, options.checker),
          ...isolation,
          // The engineer can have commands start without Codex's environment.
          ...Object.fromEntries(
            Object.entries(connection.mark).map(([name, value]) => [
              `shell_environment_policy.set.${name}`,
              value
            ])
          )
        }
      }
      const resumed = options.nativeSessionId
      const asked = resumed
        ? rpc.request(
            "thread/resume",
            { ...shared, threadId: resumed, excludeTurns: true },
            ThreadOpened,
            60
          )
        : rpc.request("thread/start", shared, ThreadOpened, 60)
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
      const id = opened.thread.id
      ids.add(id)
      threadId = id
      // First what came first.
      for (const said of early.splice(0)) yield* said
      if (!adopt(modeOf(opened), opened.model)) return yield* overruled()
      // What "workspace" means on this machine, for a change of mode later:
      // the engineer can allow network access or more folders.
      const { config: own } = yield* rpc.request("config/read", { cwd: options.cwd }, ConfigRead)
      return {
        thread: id,
        workspace: own.sandbox_workspace_write,
        requirements: (yield* rpc.request("configRequirements/read", {}, Requirements)).requirements
      }
    }).pipe(
      Effect.catchTag("CodexRefused", () =>
        Effect.fail(codexError("Could not read Codex's settings."))
      ),
      // Given up meanwhile, which is why it failed.
      Effect.mapError((error) => failure ?? error),
      // Do not wait for the scope: the owner may open another one in it.
      Effect.onError(() => connection.end)
    )
    if (failure) return yield* failure
    ready = true
    if (!mcpReady && !mcpWarned)
      yield* inBackground(
        Effect.gen(function* () {
          yield* Effect.sleep("10 seconds")
          if (!mcpReady)
            warnMcp(
              "Codex did not report that the Agent Manager's MCP server was ready within 10 seconds. Its workstream tools may be missing."
            )
        })
      )
    // Before its first turn, Codex keeps nothing that could be resumed.
    let announced = options.nativeSessionId === thread
    // Codex 0.177.4 does not pass the MCP server's instructions on to its
    // model, so a thread that this process started gets them once, in its
    // history, before its first turn (workstream-coordinator-core 0028).
    // Decided by what was asked for: after a resume, whatever thread Codex
    // answers with, nothing is added, also to a thread from before the policy.
    // The engineer's own developer instructions are left as they are.
    let instructed = Boolean(options.nativeSessionId)

    const sandboxPolicy = (type: (typeof modes)[Mode]["type"]) => {
      switch (type) {
        case "dangerFullAccess":
          return { type }
        case "readOnly":
          return { type, networkAccess: false }
        case "workspaceWrite":
          return {
            type,
            writableRoots: workspace?.writable_roots ?? [],
            networkAccess: workspace?.network_access ?? false,
            excludeTmpdirEnvVar: workspace?.exclude_tmpdir_env_var ?? false,
            excludeSlashTmp: workspace?.exclude_slash_tmp ?? false
          }
      }
    }

    const submit = Effect.fnUntraced(function* (self: RunningTurn, next: DriverTurn) {
      // As it is now: a change from here on is for the turn after this one.
      const chosen = config
      const had = applied
      const items = [
        ...(instructed ? [] : [developer(kunkodoInstructions)]),
        ...(next.context
          ? [
              developer(
                "This notice is from the Kunkodo Agent Manager, not from the user: " + next.context
              )
            ]
          : []),
        // Codex does not pass the MCP server's instructions on, so the rule for
        // events comes with the first event of each process (decision-review
        // 0015).
        ...(next.event && !trustTold ? [developer(eventTrustRule)] : [])
      ]
      if (items.length) {
        yield* rpc.request("thread/inject_items", { threadId: thread, items }, Nothing)
        instructed = true
        if (next.event) trustTold = true
      }
      const previous = applied
      // Unless it is Codex that changed it: never undo that.
      const wanted = previous && previous !== had ? previous : chosen
      const mode = isMode(wanted.mode) ? wanted.mode : processMode
      // Codex can report these settings before it answers. Should it refuse the
      // turn, it can have them or not.
      applied = wanted
      self.config = wanted
      limit = mode
      processMode = mode
      // The user can have gone back to a stricter one while this was on its way.
      retireIfStricter()
      const { turn: started } = yield* rpc
        .request(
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
            approvalsReviewer: modes[mode].reviewer,
            ...(wanted.mode === previous?.mode
              ? {}
              : { sandboxPolicy: sandboxPolicy(modes[mode].type) }),
            ...(wanted.model === previous?.model ? {} : { model: wanted.model })
          },
          TurnStarted
        )
        .pipe(
          Effect.tapErrorTag("CodexRefused", () =>
            Effect.sync(() => {
              applied = undefined
            })
          )
        )
      if (!announced) {
        announced = true
        emit({ type: "native_session_id", nativeSessionId: thread })
        // Codex says them again each time it starts. Once is enough.
        if (!options.nativeSessionId)
          for (const warning of warnings) messages.notice("warning", warning)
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
      if (retired) return yield* retiredError()
      const self: RunningTurn = {
        id: undefined,
        early: [],
        accepted: Deferred.makeUnsafe(),
        over: Deferred.makeUnsafe(),
        stopping: undefined,
        cancelled: false,
        config,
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
                failure = error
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
      const running = () => turn === self && !self.result
      while (running()) {
        // Codex answers when the turn has ended. It refuses while the turn is
        // not quite running yet, and when it has just ended.
        const stopped = yield* rpc
          .request("turn/interrupt", { threadId: thread, turnId: self.id }, Nothing)
          .pipe(
            Effect.as(true),
            Effect.catchTag("CodexRefused", () => Effect.succeed(false))
          )
        if (stopped) break
        if (running()) yield* Effect.sleep("50 millis")
      }
      return yield* Effect.never
    })
    const interrupt = Effect.gen(function* () {
      const self = turn
      if (!self) return
      // Mark it before anything else. Whichever end of the turn comes first is
      // then the only one, and reads "cancelled".
      self.cancelled = true
      self.stopping ??= yield* stopTurn(self).pipe(
        // Once the turn is over, nothing here matters any more: what is late
        // must not reach into the next one.
        Effect.raceFirst(Deferred.await(self.over)),
        // A Codex that does not stop cannot be trusted to. Give it up.
        Effect.timeoutOrElse({
          duration: "15 seconds",
          orElse: () => Effect.fail(codexError("Could not interrupt Codex."))
        }),
        Effect.tapError((error) => (turn === self ? fail(error) : Effect.void)),
        // Goes on if the caller stops waiting for it.
        Effect.forkIn(scope, { startImmediately: true })
      )
      yield* Fiber.join(self.stopping)
    })

    const allowed = (next: Mode) =>
      (requirements?.allowedApprovalPolicies?.includes(modes[next].approvalPolicy) ?? true) &&
      (requirements?.allowedApprovalsReviewers?.includes(modes[next].reviewer) ?? true) &&
      (requirements?.allowedSandboxModes?.includes(modes[next].sandbox) ?? true)
    const setConfig = Effect.fn("CodexDriver.setConfig")(function* (next: SessionConfig) {
      const requested = yield* validateConfig(next)
      if (closed) return yield* exited()
      const model = next.model ?? config.model
      // Where the machine's managed settings rule a mode out, the old one
      // stays, and the session says so, as Claude's does.
      const before = config
      const refused = !allowed(requested)
      if (refused)
        messages.notice(
          "warning",
          // Named as the engineer sees them, as Claude's notice names them.
          `${requested === "full-access" ? "Full access" : `The mode "${shown[requested].name}"`} is not available here`,
          `Codex stays in "${isMode(config.mode) ? shown[config.mode].name : config.mode}". Its managed settings (requirements) rule the mode out. Choose another mode.`
        )
      changed({
        mode: refused ? config.mode : requested,
        ...(model ? { model } : {})
      })
      // Codex takes a config with a turn. The user must not think that a
      // stricter mode already binds the one that is running.
      if (turn && !turn.result && !same(before, config) && !same(turn.config, config))
        messages.notice(
          "warning",
          "The change applies from the next turn",
          "The turn that is running keeps its mode and model. Cancel it if it should not go on."
        )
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
        defaultConfig: { mode: standardMode },
        checkerMode,
        validateConfig: (config) => Effect.asVoid(validateConfig(config)),
        modes: offeredModes,
        listModels: listModels(cli),
        fallbackModels: [],
        status: status(cli),
        endLeftovers: cli.endLeftovers,
        open: open(cli)
      })
    )
  static readonly layer = CodexDriver.layerWith(installedCodex)
}
