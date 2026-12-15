import {
  AgentError,
  type AgentKind,
  type ConfigId,
  type IdempotencyKey,
  type InvalidConfigOption,
  type PermissionOutcome,
  type PermissionRequestId,
  type Prompt,
  type Session,
  SessionClosed,
  type SessionConfig,
  SessionHasNoWorktree,
  type SessionId,
  SessionNotClosed,
  type SessionNotFound,
  type StoreError,
  type ToolCallId
} from "@kunkodo/protocol"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  FiberSet,
  Latch,
  Option,
  Semaphore,
  Stream
} from "effect"
import type {
  AgentDriver,
  DriverEvent,
  DriverSession,
  OpenError,
  OpenOptions,
  TurnEnded
} from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { internalError } from "./SessionLog.ts"
import { PermissionStore } from "./PermissionStore.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { SessionStore } from "./SessionStore.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { type DispatchedPrompt, UpdateLog } from "./UpdateLog.ts"

/** A turn from its dispatch until its end is recorded. */
interface Turn {
  /** Set, and `stop` completed, once someone cancelled it. It then ends `cancelled`. */
  stopping: boolean
  readonly stop: Deferred.Deferred<void>
  readonly ended: Deferred.Deferred<void>
}

/** A running agent process. */
interface Agent {
  readonly session: DriverSession
  /** Answers on their way to the agent. They end with the process. */
  readonly answers: FiberSet.FiberSet
  /** The config this process was last given. */
  config: SessionConfig
  /** What the manager has to tell the agent with its next prompt. */
  context: string | undefined
}

/** What is in memory for a session. Everything here can be lost: the stores have the rest. */
interface Actor {
  readonly id: SessionId
  /** Held for every write, and every change to the fields below. */
  readonly lock: Semaphore.Semaphore
  /** Held by commands of several steps, so that they run one at a time. */
  readonly commands: Semaphore.Semaphore
  /** Open when there may be a prompt to run. */
  readonly work: Latch.Latch
  /** Requests an agent is waiting on. */
  readonly permissions: Map<
    PermissionRequestId,
    {
      readonly toolCallId: ToolCallId
      readonly tell: (outcome: PermissionOutcome) => Effect.Effect<unknown>
    }
  >
  agent: Agent | undefined
  turn: Turn | undefined
  /** Whether the latest process has been given a turn. */
  progress: boolean
  /** No new turn starts. */
  closing: boolean
}

type AttemptError = OpenError | SessionNotFound | SessionClosed | InvalidConfigOption | StoreError

const agentNames: Record<AgentKind, string> = { claude: "Claude", codex: "Codex" }

const cancelled: PermissionOutcome = { outcome: "cancelled" }

const restartedContext =
  "The Agent Manager restarted while your last turn was running. Work from that turn may have " +
  "been lost, possibly including the last message itself, which you may never have received. " +
  "Check the current state before you rely on anything from that turn."

const memoryLostContext =
  "This session has an earlier conversation that could not be resumed, so you do not have it. " +
  "The working folder may already contain work from it. Ask if you need to know more."

const describe = (error: AttemptError): string => {
  switch (error._tag) {
    case "AgentCliMissing":
      return `${agentNames[error.agent]} is not installed. Version ${error.requiredVersion} or later is needed.`
    case "AgentCliTooOld":
      return `${agentNames[error.agent]} ${error.foundVersion} is too old. Version ${error.requiredVersion} or later is needed.`
    case "AgentNotLoggedIn":
      return `${agentNames[error.agent]} is not logged in.`
    case "AgentError":
      return error.message
    case "InvalidConfigOption":
      return `The agent does not accept the ${error.configId} "${error.value}".`
    case "AgentSessionLost":
    case "SessionNotFound":
    case "SessionClosed":
    case "StoreError":
      return "The Agent Manager could not read or write the session."
  }
}

/**
 * Runs every session's agent, each on its own.
 *
 * A session with prompts to run has one **runner** fiber. It alone opens and
 * closes the agent process, one at a time, and starts turns. Commands from
 * clients and events from the agent change the session under its `lock`:
 *
 * - The lock is uninterruptible, so nothing comes between a write, the change
 *   in memory that goes with it, and waking the feed.
 * - No driver call is made under it, so an agent that hangs never blocks
 *   a command. The runner makes them, or they have a time limit.
 *
 * The runner survives anything an attempt to run the agent does, including
 * defects. When the manager's scope closes, the runners are interrupted, which
 * ends every process and writes nothing: a turn that was running stays
 * `running` in the store, exactly as after a crash, and the next start recovers
 * both the same way.
 */
export const makeSessionActors = Effect.gen(function* () {
  const sessions = yield* SessionStore
  const projects = yield* ProjectStore
  const log = yield* UpdateLog
  const permissions = yield* PermissionStore
  const feed = yield* UpdateFeed
  const ids = yield* IdGenerator
  const drivers = yield* AgentDrivers
  const checkouts = yield* SessionCheckouts
  const settings = yield* SessionSettings

  // Never removed from: it is one small record for each session used since
  // the Agent Manager started.
  const actors = new Map<SessionId, Actor>()
  const runners = yield* FiberMap.make<SessionId, never, never>()
  const runInMap = yield* FiberMap.runtime(runners)<never>()
  const commandFibers = yield* FiberSet.make()

  const actorOf = Effect.fnUntraced(function* (id: SessionId) {
    const created: Actor = {
      id,
      lock: yield* Semaphore.make(1),
      commands: yield* Semaphore.make(1),
      work: yield* Latch.make(),
      permissions: new Map(),
      agent: undefined,
      turn: undefined,
      progress: false,
      closing: false
    }
    const actor = actors.get(id) ?? created
    actors.set(id, actor)
    return actor
  })

  /** The actor of a session that exists, even if its row cannot be read. */
  const find = Effect.fnUntraced(function* (id: SessionId) {
    const actor = actors.get(id)
    if (actor !== undefined) return actor
    yield* sessions.isClosed(id)
    return yield* actorOf(id)
  })

  /** Every write to a session goes through here. */
  const locked =
    (actor: Actor) =>
    <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      self.pipe(Effect.ensuring(feed.wake(actor.id)), actor.lock.withPermit, Effect.uninterruptible)

  /**
   * Runs a command in a fiber of the manager's, one at a time per session. A
   * caller that goes away stops waiting for it, and cannot leave it half done.
   */
  const command =
    (actor: Actor) =>
    <A, E>(self: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      FiberSet.run(commandFibers, actor.commands.withPermit(self)).pipe(Effect.flatMap(Fiber.join))

  // ── Steps that run under the lock ─────────────────────────────────────────

  /** Cancels what is pending, in the store and then with the agent. */
  const cancelPermissions = Effect.fnUntraced(function* (actor: Actor) {
    const requests = yield* permissions.cancelPending(actor.id)
    for (const [id, { tell }] of actor.permissions) {
      actor.permissions.delete(id)
      yield* tell(cancelled)
    }
    return requests.length > 0
  })

  const endTurn = Effect.fnUntraced(function* (actor: Actor, turn: Turn, end: TurnEnded) {
    yield* cancelPermissions(actor)
    yield* log.append(actor.id, {
      sessionUpdate: "state_update",
      state: "idle",
      // Whatever the agent called it: by then the cancel has dropped the
      // prompts and the permission requests.
      ...(turn.stopping
        ? { stopReason: "cancelled" }
        : end.stopReason === "error"
          ? { stopReason: end.stopReason, error: end.error }
          : { stopReason: end.stopReason })
    })
    actor.turn = undefined
    yield* Deferred.succeed(turn.ended, undefined)
  })

  /**
   * Settles a session that the store says is mid-turn when no turn is running:
   * after a restart, or when the end of a turn could not be written.
   */
  const recoverIfCutOff = Effect.fnUntraced(function* (actor: Actor) {
    if (actor.turn === undefined) yield* sessions.recover(actor.id)
  })

  /**
   * Takes the next prompt and starts its turn in the store. Returns none when
   * there is nothing to run. With `retire`, the process is given up in the
   * same step, so a prompt comes either before and is run by it, or after and
   * starts the next one.
   */
  const dispatch = Effect.fnUntraced(function* (
    actor: Actor,
    { retire }: { readonly retire: boolean }
  ) {
    const next = actor.closing ? Option.none<DispatchedPrompt>() : yield* log.dispatchNext(actor.id)
    if (Option.isNone(next)) {
      yield* actor.work.close
      if (retire) actor.agent = undefined
      return undefined
    }
    const turn: Turn = {
      stopping: false,
      stop: yield* Deferred.make<void>(),
      ended: yield* Deferred.make<void>()
    }
    actor.turn = turn
    actor.progress = true
    return { turn, prompt: next.value }
  })

  /**
   * Cancels the running turn, if there is one, and drops the prompts behind
   * it. The runner then stops the agent, even if a write here failed.
   */
  const requestStop = Effect.fnUntraced(function* (actor: Actor) {
    const turn = actor.turn
    if (turn === undefined || turn.stopping) {
      yield* log.dropUndispatched(actor.id)
      return turn
    }
    turn.stopping = true
    yield* Effect.gen(function* () {
      yield* log.dropUndispatched(actor.id)
      if (yield* cancelPermissions(actor)) {
        yield* log.append(actor.id, { sessionUpdate: "state_update", state: "running" })
      }
    }).pipe(Effect.ensuring(Deferred.succeed(turn.stop, undefined)))
    return turn
  })

  /** Back to `running` once the last request is answered. */
  const resumeTurn = Effect.fnUntraced(function* (actor: Actor) {
    if (actor.permissions.size === 0 && actor.turn !== undefined) {
      yield* log.append(actor.id, { sessionUpdate: "state_update", state: "running" })
    }
  })

  const onEvent = Effect.fnUntraced(function* (actor: Actor, agent: Agent, event: DriverEvent) {
    switch (event.type) {
      case "native_session_id":
        return yield* sessions.setNativeSessionId(actor.id, event.nativeSessionId)
      case "update":
        yield* log.append(actor.id, event.update)
        return
      case "config_changed":
        // `agent.config` stays what we last set. If a choice of the user's
        // crossed with this, the two then differ, and the agent is given the
        // stored one, which is the one the user sees, before its next turn.
        yield* sessions.setConfig(actor.id, event.config)
        return
      case "permission_requested": {
        const { type: _, answer, ...request } = event
        const tell = (outcome: PermissionOutcome) =>
          FiberSet.run(
            agent.answers,
            answer(outcome).pipe(
              Effect.tapCause((cause) =>
                Effect.logError(`Session ${actor.id}: an answer did not reach the agent`, cause)
              )
            )
          )
        // Nobody is left to ask.
        if (actor.turn === undefined || actor.turn.stopping) return yield* tell(cancelled)
        const id = yield* ids.permissionRequestId
        yield* permissions.record({ ...request, id, sessionId: actor.id })
        actor.permissions.set(id, { toolCallId: request.subject.toolCall.toolCallId, tell })
        if (actor.permissions.size === 1) {
          yield* log.append(actor.id, { sessionUpdate: "state_update", state: "requires_action" })
        }
        return
      }
      case "permission_withdrawn":
        for (const [id, { toolCallId }] of actor.permissions) {
          if (toolCallId !== event.toolCallId) continue
          yield* permissions.resolve(id, cancelled).pipe(
            // Not in the store as we know it. Either way it is not pending.
            Effect.catchTags({
              PermissionRequestNotFound: () => Effect.void,
              PermissionAlreadyAnswered: () => Effect.void,
              InvalidPermissionOption: () => Effect.void
            })
          )
          actor.permissions.delete(id)
          yield* resumeTurn(actor)
        }
        return
      case "turn_ended":
        if (actor.turn !== undefined) yield* endTurn(actor, actor.turn, event)
        return
    }
  })

  /**
   * After an attempt to run the agent failed. The process is gone by now.
   *
   * A turn that was running ends with the error. Without one, if the process
   * never got as far as a turn, the prompts stay where they are and the
   * transcript says why. Nothing retries that by itself, since the usual
   * causes need the engineer: the next prompt, config change or restart does.
   */
  const settle = Effect.fnUntraced(function* (
    actor: Actor,
    agent: AgentKind | undefined,
    cause: Cause.Cause<AttemptError>
  ) {
    const error = Cause.findErrorOption(cause)
    const message = Option.isSome(error)
      ? describe(error.value)
      : "Something went wrong in the Agent Manager."
    const turn = actor.turn
    if (turn !== undefined) {
      return yield* endTurn(actor, turn, {
        type: "turn_ended",
        stopReason: "error",
        error: { code: internalError, message }
      }).pipe(
        // If it cannot be written, the store still says `running`, and
        // `recoverIfCutOff` settles it before the next turn.
        Effect.ensuring(
          Effect.suspend(() => {
            actor.turn = undefined
            actor.permissions.clear()
            return Deferred.succeed(turn.ended, undefined)
          })
        )
      )
    }
    if (actor.progress) return
    // First, so that a failure to write the notice cannot make this a loop.
    yield* actor.work.close
    yield* log.append(actor.id, {
      sessionUpdate: "notice",
      severity: "error",
      title: `${agent === undefined ? "The agent" : agentNames[agent]} could not start`,
      description: `${message} Waiting prompts are kept. To try again, send a prompt or change the model or mode.`
    })
  })

  // ── The runner ────────────────────────────────────────────────────────────

  const giveConfig = Effect.fnUntraced(function* (
    agent: Agent,
    kind: AgentKind,
    config: SessionConfig
  ) {
    yield* agent.session.setConfig(config).pipe(
      Effect.timeoutOrElse({
        duration: settings.responseTimeout,
        orElse: () =>
          Effect.fail(
            new AgentError({ agent: kind, message: "The agent did not answer a config change." })
          )
      })
    )
    agent.config = config
  })

  /** Starts the agent process, which the scope then owns. */
  const openAgent = Effect.fnUntraced(function* (
    actor: Actor,
    driver: AgentDriver,
    session: Session
  ) {
    const { nativeSessionId, interruptedAt } = yield* sessions.resumeState(actor.id)
    const open = (options: OpenOptions) =>
      driver.open(options).pipe(
        Effect.timeoutOrElse({
          duration: settings.startTimeout,
          orElse: () =>
            Effect.fail(
              new AgentError({ agent: driver.kind, message: "The agent did not start in time." })
            )
        })
      )
    const options = { cwd: session.checkout.path, config: session.config }
    const opened =
      nativeSessionId === null
        ? { session: yield* open(options), memoryLost: false }
        : yield* open({ ...options, nativeSessionId }).pipe(
            Effect.map((resumed) => ({ session: resumed, memoryLost: false })),
            Effect.catchTag("AgentSessionLost", () =>
              Effect.map(open(options), (fresh) => ({ session: fresh, memoryLost: true }))
            )
          )
    const context = [
      ...(interruptedAt === null ? [] : [restartedContext]),
      ...(opened.memoryLost ? [memoryLostContext] : [])
    ]
    const agent: Agent = {
      session: opened.session,
      answers: yield* FiberSet.make(),
      config: session.config,
      context: context.length === 0 ? undefined : context.join("\n\n")
    }
    // Runs before the process is ended, so no command talks to a dying one.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (actor.agent === agent) actor.agent = undefined
      })
    )
    yield* Effect.gen(function* () {
      if (opened.memoryLost) {
        yield* log.append(actor.id, {
          sessionUpdate: "notice",
          severity: "warning",
          title: `${agentNames[driver.kind]} no longer remembers this session`,
          description:
            "Its record of the conversation is gone, so it starts again without it. The transcript and the files are not affected."
        })
      }
      actor.agent = agent
    }).pipe(locked(actor))
    return agent
  })

  /** Once the agent has its first prompt, it knows what there was to tell it. */
  const told = Effect.fnUntraced(function* (actor: Actor, agent: Agent) {
    if (agent.context === undefined) return
    agent.context = undefined
    // If this fails, the agent is told again by its next process: harmless.
    yield* sessions.clearInterrupted(actor.id).pipe(Effect.ignore({ log: true }))
  })

  /** Runs a dispatched turn to its end. Fails when the agent has to be ended. */
  const runTurn = Effect.fnUntraced(function* (
    actor: Actor,
    agent: Agent,
    kind: AgentKind,
    { turn, prompt }: { readonly turn: Turn; readonly prompt: DispatchedPrompt }
  ) {
    const accepted = yield* agent.session
      .startTurn({
        messageId: prompt.messageId,
        prompt: prompt.prompt,
        ...(agent.context === undefined ? {} : { context: agent.context })
      })
      .pipe(Effect.andThen(told(actor, agent)), Effect.forkChild({ startImmediately: true }))
    const stop = Fiber.join(accepted).pipe(
      Effect.andThen(agent.session.interrupt),
      Effect.andThen(Effect.never),
      Effect.timeoutOrElse({
        duration: settings.responseTimeout,
        orElse: () =>
          Effect.fail(new AgentError({ agent: kind, message: "The agent did not stop in time." }))
      })
    )
    yield* Effect.raceAllFirst([
      Deferred.await(turn.ended),
      Fiber.join(accepted).pipe(Effect.andThen(Effect.never)),
      Deferred.await(turn.stop).pipe(Effect.andThen(stop))
    ])
    yield* Fiber.interrupt(accepted)
    yield* told(actor, agent)
  })

  /** Runs turns until there has been nothing to do for `idleTimeout`. */
  const runTurns = Effect.fnUntraced(function* (actor: Actor, agent: Agent, kind: AgentKind) {
    while (true) {
      // A change made while the agent was starting, or that it did not take.
      yield* Effect.gen(function* () {
        const { config } = yield* sessions.get(actor.id)
        if (config.mode !== agent.config.mode || config.model !== agent.config.model) {
          yield* giveConfig(agent, kind, config)
        }
      }).pipe(actor.commands.withPermit)

      let next = yield* locked(actor)(dispatch(actor, { retire: false }))
      if (next === undefined) {
        const woken = yield* actor.work.await.pipe(Effect.timeoutOption(settings.idleTimeout))
        if (Option.isSome(woken)) continue
        next = yield* locked(actor)(dispatch(actor, { retire: true }))
        if (next === undefined) return
      }
      yield* runTurn(actor, agent, kind, next)
    }
  })

  /** One agent process, from its start to its end. */
  const runAgent = Effect.fnUntraced(function* (actor: Actor, session: Session) {
    const driver = yield* drivers.get(session.agent)
    const agent = yield* openAgent(actor, driver, session)
    const events = agent.session.events.pipe(
      Stream.runForEach((event) => locked(actor)(onEvent(actor, agent, event))),
      Effect.andThen(
        Effect.fail(new AgentError({ agent: driver.kind, message: "The agent process ended." }))
      )
    )
    yield* Effect.raceFirst(events, runTurns(actor, agent, driver.kind))
  }, Effect.scoped)

  const runner = Effect.fnUntraced(function* (actor: Actor) {
    while (true) {
      yield* actor.work.await
      actor.progress = false
      let agent: AgentKind | undefined
      const attempt = Effect.gen(function* () {
        yield* locked(actor)(recoverIfCutOff(actor))
        const waiting = yield* locked(actor)(
          Effect.gen(function* () {
            const found = yield* log.hasUndispatched(actor.id)
            if (!found) yield* actor.work.close
            return found
          })
        )
        if (!waiting) return
        const session = yield* sessions.get(actor.id)
        agent = session.agent
        yield* runAgent(actor, session)
      })
      // Not this fiber's own interruption: that ends the loop, and at shutdown
      // leaves a running turn as it is, for the next start to recover.
      const exit = yield* Effect.exit(attempt)
      if (Exit.isSuccess(exit)) continue
      const error = Cause.findErrorOption(exit.cause)
      yield* Option.isSome(error)
        ? Effect.logWarning(`Session ${actor.id}: the agent stopped (${error.value._tag})`)
        : Effect.logError(`Session ${actor.id}: the agent stopped`, exit.cause)
      yield* locked(actor)(settle(actor, agent, exit.cause)).pipe(
        // The store has logged why. The session is settled when it is next used.
        Effect.catchTags({ StoreError: () => Effect.void, SessionNotFound: () => Effect.void })
      )
    }
  })

  /** Has the session's runner look for a prompt to run. */
  const kick = Effect.fnUntraced(function* (actor: Actor) {
    yield* Effect.sync(() => runInMap(actor.id, runner(actor), { onlyIfMissing: true }))
    yield* actor.work.open
  })

  const kickIfWaiting = Effect.fnUntraced(
    function* (actor: Actor) {
      if (yield* log.hasUndispatched(actor.id)) yield* kick(actor)
    },
    // What it is called after has been done. The next prompt kicks again.
    Effect.ignore({ log: true })
  )

  // ── Commands ──────────────────────────────────────────────────────────────

  /**
   * Returns once the prompt is stored, without waiting for the agent. A retry
   * of one that still waits makes a stopped runner try again.
   */
  const prompt = Effect.fn("SessionActors.prompt")(function* (
    sessionId: SessionId,
    content: Prompt,
    idempotencyKey?: IdempotencyKey
  ) {
    const actor = yield* find(sessionId)
    return yield* Effect.gen(function* () {
      const appended = yield* log.appendUserMessage(
        {
          sessionId,
          messageId: yield* ids.userMessageId,
          content,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey })
        },
        { closing: actor.closing }
      )
      yield* appended.duplicate ? kickIfWaiting(actor) : kick(actor)
      return { messageId: appended.messageId }
    }).pipe(locked(actor))
  })

  /** Returns once the turn has ended, which `responseTimeout` bounds. */
  const cancel = Effect.fn("SessionActors.cancel")(function* (sessionId: SessionId) {
    const actor = yield* find(sessionId)
    const turn = yield* Effect.gen(function* () {
      if (yield* sessions.isClosed(sessionId)) return yield* new SessionClosed({ sessionId })
      yield* recoverIfCutOff(actor)
      return yield* requestStop(actor)
    }).pipe(locked(actor))
    if (turn !== undefined) yield* Deferred.await(turn.ended)
  })

  /**
   * The order is the one `SessionStore.close` asks for, so that no prompt runs
   * in a session that is being closed, whatever fails on the way. Decodes
   * nothing of the session until it is closed, so one whose row cannot be read
   * closes too, and then fails for want of a session to return.
   */
  const close = Effect.fn("SessionActors.close")(function* (sessionId: SessionId) {
    const actor = yield* find(sessionId)
    return yield* Effect.gen(function* () {
      if (yield* sessions.isClosed(sessionId)) return yield* sessions.get(sessionId)
      const turn = yield* Effect.gen(function* () {
        // From here on no prompt is accepted and none is dispatched.
        actor.closing = true
        return yield* requestStop(actor)
      }).pipe(locked(actor))
      if (turn !== undefined) yield* Deferred.await(turn.ended)
      // Ends the process, or its start.
      yield* FiberMap.remove(runners, sessionId)
      const closed = yield* Effect.gen(function* () {
        yield* recoverIfCutOff(actor)
        return yield* sessions.close(sessionId)
      }).pipe(locked(actor))
      return closed.session
    }).pipe(
      // Still open, so it has to work again.
      Effect.onError(() =>
        Effect.suspend(() => {
          actor.closing = false
          return kickIfWaiting(actor)
        })
      ),
      command(actor)
    )
  })

  const setConfig = Effect.fn("SessionActors.setConfig")(function* (
    sessionId: SessionId,
    configId: ConfigId,
    value: string
  ) {
    const actor = yield* find(sessionId)
    return yield* Effect.gen(function* () {
      const session = yield* sessions.get(sessionId)
      if (session.closedAt !== undefined) return yield* new SessionClosed({ sessionId })
      const driver = yield* drivers.get(session.agent)
      const change = { [configId]: value }
      const config: SessionConfig = { ...session.config, ...change }
      yield* driver.validateConfig(config)
      if (actor.agent !== undefined) {
        yield* giveConfig(actor.agent, session.agent, config).pipe(
          // Stored all the same: the agent gets it before its next turn, or
          // when it is next opened. Only a refusal is the caller's to fix.
          Effect.catchTag("AgentError", (error) =>
            Effect.logWarning(`Session ${sessionId}: ${error.message}`)
          )
        )
      }
      const changed = yield* locked(actor)(sessions.setConfig(sessionId, change))
      // The old config may be why the agent did not start.
      yield* kickIfWaiting(actor)
      return changed.session
    }).pipe(command(actor))
  })

  const answer = Effect.fn("SessionActors.answer")(function* (
    requestId: PermissionRequestId,
    outcome: PermissionOutcome
  ) {
    const { request } = yield* permissions.get(requestId)
    const actor = yield* actorOf(request.sessionId)
    yield* Effect.gen(function* () {
      yield* permissions.resolve(requestId, outcome)
      const pending = actor.permissions.get(requestId)
      if (pending === undefined) return
      actor.permissions.delete(requestId)
      yield* pending.tell(outcome)
      // The answer is stored and given, so the caller must not be told
      // that it failed. The turn's end sets the state again.
      yield* resumeTurn(actor).pipe(Effect.ignore({ log: true }))
    }).pipe(locked(actor))
  })

  const removeWorktree = Effect.fn("SessionActors.removeWorktree")(function* (
    sessionId: SessionId
  ) {
    const actor = yield* find(sessionId)
    yield* Effect.gen(function* () {
      const { projectId, checkout, closedAt } = yield* sessions.get(sessionId)
      if (closedAt === undefined) return yield* new SessionNotClosed({ sessionId })
      if (checkout.type === "shared" || checkout.removed) {
        return yield* new SessionHasNoWorktree({ sessionId })
      }
      // A session's project is never deleted, only marked removed.
      const project = yield* projects
        .getIncludingRemoved(projectId)
        .pipe(Effect.catchTag("ProjectNotFound", Effect.die))
      yield* checkouts.remove({ sessionId, projectPath: project.path, checkout })
      yield* locked(actor)(sessions.markWorktreeRemoved(sessionId))
    }).pipe(Effect.uninterruptible, command(actor))
  })

  // ── Startup ───────────────────────────────────────────────────────────────

  const eachOf = <E>(
    list: Effect.Effect<ReadonlyArray<SessionId>, StoreError>,
    run: (actor: Actor) => Effect.Effect<void, E>
  ) =>
    list.pipe(
      Effect.flatMap(
        Effect.forEach(
          (id) =>
            actorOf(id).pipe(
              Effect.flatMap(run),
              Effect.tapCause((cause) =>
                Effect.logError(`Session ${id} could not be recovered`, cause)
              ),
              Effect.exit
            ),
          { discard: true }
        )
      ),
      // Each session is also recovered when it is next used.
      Effect.ignore({ log: true })
    )

  yield* eachOf(sessions.listUnfinished, (actor) => locked(actor)(recoverIfCutOff(actor)))
  yield* eachOf(sessions.listWithUndispatched, kick)

  return { prompt, cancel, close, setConfig, answer, removeWorktree }
})
