import {
  type UserMessageId,
  AgentError,
  type AgentMode,
  type AgentKind,
  type ConfigId,
  type IdempotencyKey,
  InvalidConfigOption,
  type PermissionOutcome,
  type PermissionRequestId,
  type Prompt,
  type PromptOrigin,
  type QuestionOutcome,
  type QuestionRequestId,
  type Session,
  SessionClosed,
  type SessionConfig,
  SessionHasNoWorktree,
  type SessionId,
  SessionNotClosed,
  type SessionNotFound,
  type StoreError,
  type ToolCallId,
  WorktreeError
} from "@kunkodo/protocol"
import {
  Cause,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Fiber,
  FiberMap,
  FiberSet,
  Latch,
  Option,
  Queue,
  Result,
  Scope,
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
import { eventTrustRule } from "./AgentMcp.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { McpEndpoint } from "./KunkodoMcp.ts"
import { McpTokens } from "./McpTokens.ts"
import { internalError } from "./SessionLog.ts"
import { PermissionStore } from "./PermissionStore.ts"
import { QuestionStore } from "./QuestionStore.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { SessionStore } from "./SessionStore.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { type DispatchedPrompt, UpdateLog } from "./UpdateLog.ts"

/** A turn from its dispatch until its end is recorded. */
interface Turn {
  readonly messageId: UserMessageId
  /** Set, and `stop` completed, once someone cancelled it. It then ends `cancelled`. */
  stopping: boolean
  readonly stop: Deferred.Deferred<void>
  /** The agent ended its turn, before the manager captures the evidence. */
  readonly agentEnded: Deferred.Deferred<void>
  readonly ended: Deferred.Deferred<void>
}

/** A running agent process. */
interface Agent {
  readonly kind: AgentKind
  /** The driver's modes, for their names. */
  readonly modes: ReadonlyArray<AgentMode>
  readonly session: DriverSession
  /** Owns the calls to the driver. See `call`. */
  readonly calls: Scope.Closeable
  /**
   * The config in effect, by the agent's last word. Set as soon as the word
   * arrives, so whatever is stored later is never an older one.
   */
  config: SessionConfig
  /** A config the user chose while the agent was starting, until it has it. */
  wanted: SessionConfig | undefined
  /**
   * Held from a prompt's dispatch until the agent has it, and while the agent
   * takes a config. A change may retire the process, and a prompt that was
   * already dispatched would then be lost.
   */
  readonly starting: Semaphore.Semaphore
  /** Set as soon as the driver says it. No prompt is dispatched from then on. */
  retired: boolean
  /** Completed once all that the driver sent before it is stored. */
  readonly retirement: Deferred.Deferred<void>
  /** What the manager has to tell the agent with its next prompt. */
  context: string | undefined
}

/** Manager context a prompt carries once, and how to mark it given. */
export interface Notice {
  readonly text: string
  /** Never fails. */
  readonly given: Effect.Effect<void>
}

/** What the engineer sees a mode called, as the drivers' own notices name it. */
const modeName = (agent: Agent, mode: string) =>
  agent.modes.find((offered) => offered.id === mode)?.name ?? mode

interface Pending<Outcome> {
  readonly toolCallId: ToolCallId
  readonly tell: (outcome: Outcome) => Effect.Effect<unknown>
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
  readonly permissions: Map<PermissionRequestId, Pending<PermissionOutcome>>
  readonly questions: Map<QuestionRequestId, Pending<QuestionOutcome>>
  agent: Agent | undefined
  turn: Turn | undefined
  /** Whether the latest process has been given a turn. */
  progress: boolean
  /** No new prompt is accepted. */
  closing: boolean
  /**
   * No prompt is dispatched: the waiting ones should have been dropped and
   * could not be. Until they are, or the user sends another prompt.
   */
  held: boolean
}

/** The two scopes a process is ended by. */
interface ProcessScopes {
  readonly process: Scope.Closeable
  readonly calls: Scope.Closeable
}

type AttemptError = OpenError | SessionNotFound | SessionClosed | InvalidConfigOption | StoreError

const agentNames = new Map<AgentKind, string>([
  ["claude", "Claude"],
  ["codex", "Codex"]
])
const agentName = (kind: AgentKind) => agentNames.get(kind) ?? kind

const cancelled = { outcome: "cancelled" } as const
const pendingCount = (actor: Actor) => actor.permissions.size + actor.questions.size

const restartedContext =
  "The Agent Manager restarted while your last turn was running. Work from that turn may have " +
  "been lost, possibly including the last message itself, which you may never have received. " +
  "Check the current state before you rely on anything from that turn."

const memoryLostContext =
  "This session has an earlier conversation that could not be resumed, so you do not have it. " +
  "The working folder may already contain work from it. Ask if you need to know more."

const sameConfig = (a: SessionConfig, b: SessionConfig) => a.mode === b.mode && a.model === b.model

const describe = (error: AttemptError): string => {
  switch (error._tag) {
    case "AgentCliMissing":
      return `${agentName(error.agent)} is not installed. Version ${error.requiredVersion} or later is needed.`
    case "AgentCliTooOld":
      return `${agentName(error.agent)} ${error.foundVersion} is too old. Version ${error.requiredVersion} or later is needed.`
    case "AgentNotLoggedIn":
      return `${agentName(error.agent)} is not logged in.`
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
 * Calls the driver in a fiber that the process's `calls` scope owns. The
 * caller stops waiting after the time limit, or when it is interrupted,
 * even if the driver cannot be interrupted. The call goes on until it
 * returns or the process is ended.
 */
const call = <A, E, R>(
  { kind, calls }: Pick<Agent, "kind" | "calls">,
  self: Effect.Effect<A, E, R>,
  duration: Duration.Duration,
  late: string
): Effect.Effect<A, E | AgentError, R> =>
  Effect.forkIn(self, calls, { startImmediately: true }).pipe(
    Effect.flatMap(Fiber.await),
    Effect.flatMap((exit): Effect.Effect<A, E | AgentError> =>
      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        ? Effect.fail(new AgentError({ agent: kind, message: "The agent process ended." }))
        : exit
    ),
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.fail(new AgentError({ agent: kind, message: late }))
    })
  )

/**
 * Runs every session's agent, each on its own.
 *
 * A session with prompts to run has one **runner** fiber. It alone opens and
 * closes the agent process, one at a time, and starts turns. Commands from
 * clients and events from the agent change the session under its `lock`:
 *
 * - The lock is uninterruptible, so nothing comes between a write, the change
 *   in memory that goes with it, and waking the feed. Creation makes a bounded,
 *   interruptible Coordinator call while holding the lock to keep the first
 *   prompt from starting early. The feed wakes as soon as the session commits.
 * - No driver call is made under it, and every one has a time limit, ending the
 *   process included. So a driver that hangs delays a cancel, a close or the
 *   Agent Manager's own stop, and never blocks them.
 *
 * The runner survives anything an attempt to run the agent does, including
 * defects. When the manager's scope closes, the runners are interrupted, which
 * ends every process and writes nothing: a turn that was running stays
 * `running` in the store, exactly as after a crash, and the next start recovers
 * both the same way.
 */
export const makeSessionActors = (
  /**
   * Runs before each agent process of a session is opened, and fails it as
   * the agent's start would: a checker is attached to its workstream first.
   */
  prepare: (session: Session) => Effect.Effect<void, AgentError | StoreError> = () => Effect.void,
  checkTurn: (id: SessionId, recovering: boolean) => Effect.Effect<void> = () => Effect.void,
  /**
   * What the session's next prompt has to tell the agent besides, and what
   * marks it given once the agent has that prompt: the stale notice
   * (evidence-pointers-jira 0003). Never fails.
   */
  notices: (id: SessionId) => Effect.Effect<Notice | undefined> = () => Effect.undefined,
  /** Keeps the ordinary turn's push baseline before the prompt reaches the agent. */
  startTurn: (id: SessionId) => Effect.Effect<void> = () => Effect.void
) =>
  Effect.gen(function* () {
    const sessions = yield* SessionStore
    const projects = yield* ProjectStore
    const log = yield* UpdateLog
    const permissions = yield* PermissionStore
    const questions = yield* QuestionStore
    const feed = yield* UpdateFeed
    const ids = yield* IdGenerator
    const drivers = yield* AgentDrivers
    const checkouts = yield* SessionCheckouts
    const settings = yield* SessionSettings
    const mcpTokens = yield* McpTokens
    const mcpEndpoint = yield* McpEndpoint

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
        questions: new Map(),
        agent: undefined,
        turn: undefined,
        progress: false,
        closing: false,
        held: false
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
        self.pipe(
          Effect.ensuring(feed.wake(actor.id)),
          actor.lock.withPermit,
          Effect.uninterruptible
        )

    /**
     * Runs a command in a fiber of the manager's, one at a time per session. A
     * caller that goes away stops waiting for it, and cannot leave it half done.
     */
    const command =
      (actor: Actor) =>
      <A, E>(self: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        FiberSet.run(commandFibers, actor.commands.withPermit(self)).pipe(
          Effect.flatMap(Fiber.join)
        )

    // ── Steps that run under the lock ─────────────────────────────────────────

    /** Cancels what is pending, in the store and then with the agent. */
    const cancelRequests = Effect.fnUntraced(function* (actor: Actor) {
      const requests = yield* permissions.cancelPending(actor.id)
      for (const [id, { tell }] of actor.permissions) {
        actor.permissions.delete(id)
        yield* tell(cancelled)
      }
      const batches = yield* questions.cancelPending(actor.id)
      for (const [id, { tell }] of actor.questions) {
        actor.questions.delete(id)
        yield* tell(cancelled)
      }
      return requests.length + batches.length > 0
    })

    const endTurn = Effect.fnUntraced(function* (actor: Actor, turn: Turn, end: TurnEnded) {
      yield* Deferred.succeed(turn.agentEnded, undefined)
      yield* cancelRequests(actor)
      // The agent has stopped. Capture this turn before dispatch can give it another.
      yield* checkTurn(actor.id, false)
      yield* log.append(actor.id, {
        sessionUpdate: "state_update",
        state: "idle",
        // Whatever the agent called it: by then the cancel has dropped the
        // prompts and the requests.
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
      if (actor.turn === undefined) {
        // Keep an interrupted turn recoverable until its boundary is durable.
        yield* checkTurn(actor.id, true)
        yield* sessions.recover(actor.id)
      }
    })

    /**
     * Takes the next prompt and starts its turn in the store. Returns none when
     * there is nothing to run.
     */
    const dispatch = Effect.fnUntraced(function* (actor: Actor) {
      const next = actor.held ? Option.none<DispatchedPrompt>() : yield* log.dispatchNext(actor.id)
      if (Option.isNone(next)) {
        yield* actor.work.close
        return undefined
      }
      yield* startTurn(actor.id)
      const turn: Turn = {
        messageId: next.value.messageId,
        stopping: false,
        stop: yield* Deferred.make<void>(),
        agentEnded: yield* Deferred.make<void>(),
        ended: yield* Deferred.make<void>()
      }
      actor.turn = turn
      actor.progress = true
      return { turn, prompt: next.value }
    })

    /**
     * Drops the waiting prompts. If that fails, they are held instead: the user
     * has asked for them not to run.
     */
    const dropPrompts = Effect.fnUntraced(function* (actor: Actor, includeEvents: boolean) {
      actor.held = true
      yield* log.dropUndispatched(actor.id, includeEvents).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            if (!(yield* log.hasUndispatched(actor.id))) return
            yield* log.append(actor.id, {
              sessionUpdate: "notice",
              severity: "error",
              title: "The waiting prompts could not be dropped",
              description:
                "They are on hold. Cancel again to drop them. If you send another prompt, or the Agent Manager restarts, they run first."
            })
          }).pipe(
            // The caller gets the first failure, and the store has logged both.
            Effect.ignore
          )
        )
      )
      actor.held = false
    })

    /**
     * Cancels the running turn, if there is one, and drops the prompts behind
     * it. The runner then stops the agent, even if a write here failed.
     */
    const requestStop = Effect.fnUntraced(function* (actor: Actor, includeEvents: boolean) {
      const turn = actor.turn
      if (turn === undefined || turn.stopping) {
        yield* dropPrompts(actor, includeEvents)
        return turn
      }
      turn.stopping = true
      yield* Effect.gen(function* () {
        yield* dropPrompts(actor, includeEvents)
        if (yield* cancelRequests(actor)) {
          yield* log.append(actor.id, { sessionUpdate: "state_update", state: "running" })
        }
      }).pipe(Effect.ensuring(Deferred.succeed(turn.stop, undefined)))
      return turn
    })

    /** Back to `running` once the last request is answered. */
    const resumeTurn = Effect.fnUntraced(function* (actor: Actor) {
      if (pendingCount(actor) === 0 && actor.turn !== undefined) {
        yield* log.append(actor.id, { sessionUpdate: "state_update", state: "running" })
      }
    })

    // A driver can wait on its process when it answers. Give that work to the
    // process's scope, so the session lock never waits on it.
    const deliver =
      <Outcome>(actor: Actor, agent: Agent, answer: (outcome: Outcome) => Effect.Effect<void>) =>
      (outcome: Outcome) =>
        answer(outcome).pipe(
          Effect.tapCause((cause) =>
            Effect.logError(`Session ${actor.id}: an answer did not reach the agent`, cause)
          ),
          Effect.forkIn(agent.calls, { startImmediately: true })
        )

    const onEvent = Effect.fnUntraced(function* (actor: Actor, agent: Agent, event: DriverEvent) {
      switch (event.type) {
        case "native_session_id":
          return yield* sessions.setNativeSessionId(actor.id, event.nativeSessionId)
        case "update":
          yield* log.append(actor.id, event.update)
          return
        case "config_changed":
          // The last word so far, which may be later than this one. A choice the
          // agent has yet to be given stays, and is settled when it is.
          if (agent.wanted === undefined) yield* sessions.setConfig(actor.id, agent.config)
          return
        case "question_requested":
        case "permission_requested": {
          if (actor.turn === undefined || actor.turn.stopping)
            return yield* deliver<typeof cancelled>(actor, agent, event.answer)(cancelled)
          if (event.type === "question_requested") {
            const { toolCallId, questions: batch, answer } = event
            const id = yield* ids.questionRequestId
            yield* questions.record({ id, sessionId: actor.id, toolCallId, questions: batch })
            actor.questions.set(id, { toolCallId, tell: deliver(actor, agent, answer) })
          } else {
            const { type: _, answer, ...request } = event
            const id = yield* ids.permissionRequestId
            yield* permissions.record({ ...request, id, sessionId: actor.id })
            actor.permissions.set(id, {
              toolCallId: request.subject.toolCall.toolCallId,
              tell: deliver(actor, agent, answer)
            })
          }
          if (pendingCount(actor) === 1) {
            yield* log.append(actor.id, { sessionUpdate: "state_update", state: "requires_action" })
          }
          return
        }
        case "question_withdrawn":
          for (const [id, { toolCallId }] of actor.questions) {
            if (toolCallId !== event.toolCallId) continue
            // Withdrawn: whether it was already answered, gone or no longer
            // valid, the agent has stopped waiting, so there is nothing to undo.
            yield* questions.resolve(id, cancelled).pipe(
              Effect.catchTags({
                QuestionRequestNotFound: () => Effect.void,
                QuestionAlreadyAnswered: () => Effect.void,
                InvalidQuestionAnswer: () => Effect.void
              })
            )
            actor.questions.delete(id)
            yield* resumeTurn(actor)
          }
          return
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
        case "retired":
          yield* Deferred.succeed(agent.retirement, undefined)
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
     * The exception is a config change that came while the agent was starting
     * with the old one, which is tried at once.
     */
    const settle = Effect.fnUntraced(function* (
      actor: Actor,
      tried: Session | undefined,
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
              actor.questions.clear()
              return Deferred.succeed(turn.ended, undefined)
            })
          )
        )
      }
      if (actor.progress) return
      // First, so that a failure below cannot make this a loop.
      yield* actor.work.close
      if (tried !== undefined) {
        const { config } = yield* sessions.get(actor.id)
        if (!sameConfig(config, tried.config)) return yield* actor.work.open
      }
      // Cancelled or closed meanwhile: nobody waits for this agent any more.
      if (actor.held || !(yield* log.hasUndispatched(actor.id))) return
      if (tried?.workflow !== undefined) yield* log.failWorkflowPrompts(actor.id)
      yield* log.append(actor.id, {
        sessionUpdate: "notice",
        severity: "error",
        title: `${tried === undefined ? "The agent" : agentName(tried.agent)} could not start`,
        description: `${message} The waiting prompts are tried again with your next prompt, when you change the model or mode, or when the Agent Manager restarts.`
      })
    })

    // ── The runner ────────────────────────────────────────────────────────────

    /**
     * Gives the agent a config, and stores the one that took effect, also when
     * that comes after the caller has stopped waiting. Returns the session.
     */
    const giveConfig = (actor: Actor, agent: Agent, asked: SessionConfig) => {
      const within = <A, E>(self: Effect.Effect<A, E>) =>
        call(agent, self, settings.responseTimeout, "The agent did not answer a config change.")
      // Twice: the wait for a prompt on its way counts too, and an agent that
      // never answers must not keep the next prompt from it.
      return within(
        Effect.gen(function* () {
          const taken = yield* agent.session.setConfig(asked)
          // An older change that the driver has just sent gets here first.
          yield* Effect.yieldNow
          agent.config = taken
          return yield* Effect.gen(function* () {
            yield* sessions.setConfig(actor.id, agent.config)
            agent.wanted = undefined
            if (!sameConfig(taken, asked)) {
              yield* log.append(actor.id, {
                sessionUpdate: "notice",
                severity: "warning",
                title: `${agentName(agent.kind)} did not accept the change`,
                description: `Asked for mode "${modeName(agent, asked.mode)}" and model "${asked.model ?? "default"}", it is using mode "${modeName(agent, taken.mode)}" and model "${taken.model ?? "default"}".`
              })
            }
            return yield* sessions.get(actor.id)
          }).pipe(locked(actor))
        }).pipe(within, agent.starting.withPermit)
      )
    }

    /** Once the agent has its first prompt, it knows what there was to tell it. */
    const told = Effect.fnUntraced(function* (
      actor: Actor,
      agent: Agent,
      notice: Notice | undefined
    ) {
      if (notice !== undefined) yield* notice.given
      if (agent.context === undefined) return
      agent.context = undefined
      // If this fails, the agent is told again by its next process: harmless.
      yield* sessions.markAgentTold(actor.id).pipe(Effect.ignore({ log: true }))
    })

    /**
     * Ends what earlier agent processes of a session left running, if it had any
     * since this last succeeded: the store remembers, however the Agent Manager
     * ends. Only for a session that has no process now.
     */
    const endLeftovers = Effect.fnUntraced(function* (actor: Actor) {
      const agent = yield* sessions.runningAgent(actor.id)
      if (agent === null) return
      const driver = yield* drivers.get(agent)
      yield* driver.endLeftovers(actor.id).pipe(Effect.timeout(settings.endTimeout))
      yield* locked(actor)(sessions.setRunningAgent(actor.id, null))
    })

    /** Starts the agent process, which `process` then owns. */
    const openAgent = Effect.fnUntraced(function* (
      actor: Actor,
      driver: AgentDriver,
      session: Session,
      { process, calls }: ProcessScopes
    ) {
      const { kind } = driver
      // From a newer version. Its folder alone does not say where to run.
      if (session.checkout.type === "unknown") {
        return yield* new AgentError({
          agent: kind,
          message: `This version of the Agent Manager cannot run a session in a "${session.checkout.raw.type}" checkout.`
        })
      }
      const open = Effect.fnUntraced(function* (options: Omit<OpenOptions, "kunkodo">) {
        // Also what the last process of this run may have left, or one that could
        // not resume, so that no two agents ever work in the folder at once.
        yield* call(
          { kind, calls },
          driver.endLeftovers(actor.id),
          settings.endTimeout,
          "What an earlier agent process left running did not end in time."
        )
        yield* locked(actor)(sessions.setRunningAgent(actor.id, kind))
        // A new token for each process, now that the last one has ended.
        const token = yield* mcpTokens.issue(actor.id)
        return yield* call(
          { kind, calls },
          driver
            .open({ ...options, kunkodo: { url: mcpEndpoint.url, token } })
            .pipe(Scope.provide(process)),
          settings.startTimeout,
          "The agent did not start in time."
        )
      })
      const options = {
        sessionId: actor.id,
        cwd: session.checkout.path,
        config: session.config,
        ...(session.checker === undefined ? {} : { checker: true })
      }
      const { nativeSessionId } = yield* sessions.resumeState(actor.id)
      const opened = yield* nativeSessionId === null
        ? open(options)
        : open({ ...options, nativeSessionId }).pipe(
            Effect.catchTag("AgentSessionLost", () =>
              locked(actor)(sessions.loseMemory(actor.id)).pipe(Effect.andThen(open(options)))
            )
          )
      const { interruptedAt, memoryLostAt } = yield* sessions.resumeState(actor.id)
      const context = [
        ...(interruptedAt === null ? [] : [restartedContext]),
        ...(memoryLostAt === null ? [] : [memoryLostContext])
      ]
      const agent: Agent = {
        kind,
        modes: driver.modes,
        session: opened,
        calls,
        config: session.config,
        wanted: undefined,
        starting: yield* Semaphore.make(1),
        retired: false,
        retirement: yield* Deferred.make<void>(),
        context: context.length === 0 ? undefined : context.join("\n\n")
      }
      yield* Effect.gen(function* () {
        const { config } = yield* sessions.get(actor.id)
        if (!sameConfig(config, session.config)) agent.wanted = config
        actor.agent = agent
      }).pipe(locked(actor))
      return agent
    })

    /**
     * Dispatches the next prompt for the agent. Holds `starting` if there is one,
     * for `runTurn` to release. If this fails, the agent is ended.
     */
    const takePrompt = Effect.fnUntraced(function* (actor: Actor, agent: Agent) {
      yield* agent.starting.take(1)
      const next = yield* Effect.suspend(() =>
        agent.retired ? Effect.undefined : dispatch(actor)
      ).pipe(locked(actor))
      if (next === undefined) yield* agent.starting.release(1)
      return next
    })

    /** Runs a dispatched turn to its end. Fails when the agent has to be ended. */
    const runTurn = Effect.fnUntraced(function* (
      actor: Actor,
      agent: Agent,
      { turn, prompt }: { readonly turn: Turn; readonly prompt: DispatchedPrompt }
    ) {
      const event = prompt.origin?.type === "event" ? prompt.origin.event : undefined
      // The stale notice: given with this prompt, and then never again
      // (0003). It does not change the prompt's origin, so it counts for
      // nothing in trust and flags no decision.
      // A cancel before the agent has the prompt does not wait for it: the
      // turn settles unsent, and the notice stays for the next prompt.
      const looked = yield* Effect.raceFirst(
        notices(actor.id).pipe(Effect.map(Option.some)),
        Deferred.await(turn.stop).pipe(Effect.as(Option.none<Notice | undefined>()))
      )
      if (Option.isNone(looked)) {
        yield* agent.starting.release(1)
        return yield* locked(actor)(
          endTurn(actor, turn, { type: "turn_ended", stopReason: "cancelled" })
        )
      }
      const notice = looked.value
      // Older Codex threads kept the guidance from when they started. Give
      // forge events the current rule in the manager's own context as well.
      const context = [
        agent.context,
        notice?.text,
        event !== undefined && "author" in event && "trust" in event.author
          ? eventTrustRule
          : undefined
      ]
        .filter(Boolean)
        .join("\n")
      const start = agent.session.startTurn({
        messageId: prompt.messageId,
        prompt: prompt.prompt,
        ...(context === "" ? {} : { context })
      })
      const accepted = yield* call(
        agent,
        // Once the turn has started, that the agent was told is stored as well.
        Effect.uninterruptibleMask((restore) =>
          restore(start).pipe(Effect.andThen(locked(actor)(told(actor, agent, notice))))
        ),
        settings.startTimeout,
        "The agent did not confirm that it got the prompt. It may have, so the prompt is not sent again."
      ).pipe(
        Effect.ensuring(agent.starting.release(1)),
        Effect.forkChild({ startImmediately: true })
      )
      const stopped = yield* Deferred.await(turn.stop).pipe(
        Effect.andThen(
          Fiber.join(accepted).pipe(
            Effect.andThen(agent.session.interrupt),
            Effect.andThen(Deferred.await(turn.agentEnded)),
            (stop) => call(agent, stop, settings.responseTimeout, "The agent did not stop in time.")
          )
        ),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Effect.raceAllFirst([
        Deferred.await(turn.ended),
        Fiber.join(accepted).pipe(Effect.andThen(Effect.never)),
        Fiber.join(stopped).pipe(Effect.andThen(Effect.never))
      ])
      // The turn can end before the driver has returned from these. Leave them
      // the rest of their time, so that neither reaches into the next turn.
      yield* Fiber.join(accepted)
      yield* turn.stopping ? Fiber.join(stopped) : Fiber.interrupt(stopped)
    })

    /**
     * Runs turns until there has been nothing to do for `idleTimeout`, or the
     * process is retired. The runner starts the next one when a prompt waits.
     */
    const runTurns = Effect.fnUntraced(function* (actor: Actor, agent: Agent) {
      yield* Effect.suspend(() =>
        agent.wanted === undefined ? Effect.void : giveConfig(actor, agent, agent.wanted)
      ).pipe(actor.commands.withPermit)
      while (true) {
        let next = yield* takePrompt(actor, agent)
        if (next === undefined) {
          const retired = Deferred.await(agent.retirement)
          if (agent.retired) return yield* retired
          const woken = yield* Effect.raceFirst(actor.work.await, retired).pipe(
            Effect.timeoutOption(settings.idleTimeout)
          )
          if (Option.isSome(woken)) continue
          // A last look. A prompt after it starts the next process.
          next = yield* takePrompt(actor, agent)
          if (next === undefined) return
        }
        yield* runTurn(actor, agent, next)
      }
    })

    /**
     * Ends the process and the calls to it, and waits for that as long as
     * `endTimeout`. After that it goes on by itself, in the background.
     */
    const endProcess = Effect.fnUntraced(function* (
      actor: Actor,
      { process, calls }: ProcessScopes
    ) {
      // First, so that no command talks to a dying process.
      actor.agent = undefined
      const ending = yield* Effect.all(
        // Together, because a call that is stuck must not keep the process alive.
        [Scope.close(calls, Exit.void), Scope.close(process, Exit.void)],
        { concurrency: "unbounded", discard: true }
      ).pipe(Effect.forkDetach({ startImmediately: true }))
      const ended = yield* Fiber.await(ending).pipe(Effect.timeoutOption(settings.endTimeout))
      if (Option.isNone(ended)) {
        yield* Effect.logError(`Session ${actor.id}: the agent process could not be ended in time`)
      } else if (Exit.isFailure(ended.value)) {
        yield* Effect.logError(`Session ${actor.id}: ending the agent failed`, ended.value.cause)
      }
    })

    /** One agent process, from its start to its end. */
    const runAgent = Effect.fnUntraced(function* (actor: Actor, session: Session) {
      const driver = yield* drivers.get(session.agent)
      yield* Effect.acquireUseRelease(
        Effect.all({ process: Scope.make(), calls: Scope.make() }),
        Effect.fnUntraced(function* (scopes: ProcessScopes) {
          const agent = yield* openAgent(actor, driver, session, scopes)
          // Taken from the driver as soon as they arrive, however far behind the
          // log is, so that its last word on the config, and on itself, is known. A
          // chunk in one step: a driver may send one in the same breath as it
          // answers.
          const arrived = yield* Queue.unbounded<DriverEvent, AgentError>()
          yield* agent.session.events.pipe(
            Stream.runForEachArray((events) =>
              Effect.sync(() => {
                for (const event of events) {
                  if (event.type === "config_changed") agent.config = event.config
                  if (event.type === "retired") agent.retired = true
                }
                Queue.offerAllUnsafe(arrived, events)
              })
            ),
            Effect.andThen(
              Effect.fail(
                new AgentError({ agent: driver.kind, message: "The agent process ended." })
              )
            ),
            Effect.catchCause((cause) => Queue.failCause(arrived, cause)),
            Effect.forkIn(scopes.calls, { startImmediately: true })
          )
          const events = yield* Stream.fromQueue(arrived).pipe(
            Stream.runForEach((event) => locked(actor)(onEvent(actor, agent, event))),
            Effect.forkIn(scopes.calls, { startImmediately: true })
          )
          yield* Effect.raceFirst(Fiber.join(events), runTurns(actor, agent))
        }),
        (scopes) => endProcess(actor, scopes)
      )
    })

    const runner = Effect.fnUntraced(function* (actor: Actor) {
      while (true) {
        yield* actor.work.await
        actor.progress = false
        let tried: Session | undefined
        const attempt = Effect.gen(function* () {
          yield* locked(actor)(recoverIfCutOff(actor))
          const waiting = yield* locked(actor)(
            Effect.gen(function* () {
              const found = !actor.held && (yield* log.hasUndispatched(actor.id))
              if (!found) yield* actor.work.close
              return found
            })
          )
          if (!waiting) return
          tried = yield* sessions.get(actor.id)
          if (tried.checker !== undefined || tried.workflow !== undefined) yield* prepare(tried)
          yield* runAgent(actor, tried)
        })
        // Not this fiber's own interruption: that ends the loop, and at shutdown
        // leaves a running turn as it is, for the next start to recover.
        const exit = yield* Effect.exit(attempt)
        if (Exit.isSuccess(exit)) continue
        const error = Cause.findErrorOption(exit.cause)
        yield* Option.isSome(error)
          ? Effect.logWarning(`Session ${actor.id}: the agent stopped (${error.value._tag})`)
          : Effect.logError(`Session ${actor.id}: the agent stopped`, exit.cause)
        yield* locked(actor)(settle(actor, tried, exit.cause)).pipe(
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

    /** Hold dispatch until creation has made its initial workstream attempt. */
    const initialize = Effect.fnUntraced(function* <A, E>(
      sessionId: SessionId,
      create: Effect.Effect<A, E>
    ) {
      const actor = yield* actorOf(sessionId)
      return yield* create.pipe(Effect.ensuring(kickIfWaiting(actor)), locked(actor))
    })

    // ── Commands ──────────────────────────────────────────────────────────────

    /**
     * Returns once the prompt is stored, without waiting for the agent, with the
     * cursor of its `user_message`. A retry of one that still waits makes a
     * stopped runner try again.
     */
    const prompt = Effect.fn("SessionActors.prompt")(function* (
      sessionId: SessionId,
      content: Prompt,
      idempotencyKey?: IdempotencyKey,
      origin?: PromptOrigin
    ) {
      const actor = yield* find(sessionId)
      return yield* Effect.gen(function* () {
        const appended = yield* log.appendUserMessage(
          {
            sessionId,
            messageId: yield* ids.userMessageId,
            content,
            ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
            ...(origin === undefined ? {} : { origin })
          },
          { closing: actor.closing }
        )
        if (appended.duplicate) {
          yield* kickIfWaiting(actor)
        } else if (origin?.type !== "event") {
          // Only the user's own prompt releases the prompts they asked to drop.
          actor.held = false
          yield* kick(actor)
        } else if (!actor.held) {
          yield* kick(actor)
        }
        return { messageId: appended.messageId, cursor: appended.cursor }
      }).pipe(locked(actor))
    })

    /**
     * Returns once the turn and its evidence capture are recorded. The
     * agent has `responseTimeout` to stop, then `endTimeout` to close its process.
     */
    const cancel = Effect.fn("SessionActors.cancel")(function* (sessionId: SessionId) {
      const actor = yield* find(sessionId)
      const turn = yield* Effect.gen(function* () {
        if (yield* sessions.isClosed(sessionId)) return yield* new SessionClosed({ sessionId })
        // First, so that no failure keeps the prompts from being dropped or held.
        // Already accepted events stay queued through cancellation.
        const stopping = yield* requestStop(actor, false)
        yield* recoverIfCutOff(actor)
        // Events kept on hold by an earlier failed cancel can run now.
        if (stopping === undefined) yield* kickIfWaiting(actor)
        return stopping
      }).pipe(locked(actor))
      if (turn !== undefined) yield* Deferred.await(turn.ended)
    })

    const cancelWorkflowPrompt = Effect.fn("SessionActors.cancelWorkflowPrompt")(function* (
      sessionId: SessionId,
      messageId: UserMessageId
    ) {
      const actor = yield* find(sessionId)
      const turn = yield* Effect.gen(function* () {
        yield* log.dropPrompt(sessionId, messageId)
        const current = actor.turn
        if (current?.messageId !== messageId) return
        if (!current.stopping) {
          current.stopping = true
          yield* Deferred.succeed(current.stop, undefined)
        }
        return current
      }).pipe(locked(actor))
      if (turn !== undefined) yield* Deferred.await(turn.ended)
      yield* feed.wake(sessionId)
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
        // If this fails, the next start tries again.
        const cleanUp = endLeftovers(actor).pipe(Effect.ignore({ log: true }))
        if (yield* sessions.isClosed(sessionId)) {
          yield* cleanUp
          return yield* sessions.get(sessionId)
        }
        const turn = yield* Effect.gen(function* () {
          // From here on no prompt is accepted and none is dispatched.
          actor.closing = true
          return yield* requestStop(actor, true)
        }).pipe(locked(actor))
        if (turn !== undefined) yield* Deferred.await(turn.ended)
        // Ends the process, or its start.
        yield* FiberMap.remove(runners, sessionId)
        yield* cleanUp
        const closed = yield* Effect.gen(function* () {
          yield* recoverIfCutOff(actor)
          return yield* sessions.close(sessionId)
        }).pipe(locked(actor))
        return closed.session
      }).pipe(
        // Still open, so it has to take prompts again. None is waiting: they were
        // dropped, or are held.
        Effect.onError(() =>
          Effect.sync(() => {
            actor.closing = false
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
        // A checker stays in the mode that keeps it from changing anything.
        if (session.checker !== undefined && configId === "mode" && value !== session.config.mode)
          return yield* new InvalidConfigOption({ configId, value })
        const change = { [configId]: value }
        yield* driver.validateConfig({ ...session.config, ...change })
        while (true) {
          // With no agent running, the next one is opened with what is stored.
          const stored = yield* Effect.suspend(() =>
            actor.agent === undefined ? sessions.setConfig(sessionId, change) : Effect.undefined
          ).pipe(locked(actor))
          if (stored !== undefined) {
            // The old config may be why the agent did not start.
            yield* kickIfWaiting(actor)
            return stored.session
          }
          const agent = actor.agent
          if (agent === undefined) continue
          const { config } = yield* sessions.get(sessionId)
          const given = yield* Effect.result(giveConfig(actor, agent, { ...config, ...change }))
          if (Result.isSuccess(given)) return given.success
          // Not a refusal if the process was on its way out, as when it was idle.
          if (given.failure._tag !== "AgentError" || actor.agent === agent) {
            return yield* given.failure
          }
        }
      }).pipe(command(actor))
    })

    /** Returns the cursor of the `permission_resolved` that the answer was logged as. */
    const answer = Effect.fn("SessionActors.answer")(function* (
      requestId: PermissionRequestId,
      outcome: PermissionOutcome
    ) {
      const { request } = yield* permissions.get(requestId)
      const actor = yield* actorOf(request.sessionId)
      return yield* Effect.gen(function* () {
        const { envelope } = yield* permissions.resolve(requestId, outcome)
        const answered = { cursor: envelope.cursor }
        const pending = actor.permissions.get(requestId)
        if (pending === undefined) return answered
        actor.permissions.delete(requestId)
        yield* pending.tell(outcome)
        // The answer is stored and given, so the caller must not be told
        // that it failed. The turn's end sets the state again.
        yield* resumeTurn(actor).pipe(Effect.ignore({ log: true }))
        return answered
      }).pipe(locked(actor))
    })

    const answerQuestion = Effect.fn("SessionActors.answerQuestion")(function* (
      requestId: QuestionRequestId,
      outcome: QuestionOutcome
    ) {
      const actor = yield* actorOf(yield* questions.sessionOf(requestId))
      return yield* Effect.gen(function* () {
        const { cursor, update } = yield* questions.resolve(requestId, outcome)
        const pending = actor.questions.get(requestId)
        // Deliver exactly the answer that was logged.
        if (pending && update.sessionUpdate === "question_resolved") {
          actor.questions.delete(requestId)
          yield* pending.tell(update.outcome)
          yield* resumeTurn(actor).pipe(Effect.ignore({ log: true }))
        }
        return { cursor }
      }).pipe(locked(actor))
    })

    /** A closed session can be renamed too: its name is all a list shows of it. */
    const rename = Effect.fn("SessionActors.rename")(function* (
      sessionId: SessionId,
      title: string
    ) {
      const actor = yield* find(sessionId)
      const { session } = yield* locked(actor)(sessions.setTitle(sessionId, title))
      return session
    })

    /** The registered projects whose folder is the given one or lies inside it. */
    const projectsIn = Effect.fnUntraced(function* (folder: string) {
      return (yield* projects.list()).filter(
        ({ path }) => path === folder || path.startsWith(`${folder}/`)
      )
    })

    /**
     * Refuses while a project is registered in the worktree: another session may
     * be running there, on the shared checkout.
     *
     * Looks again once the removal is stored. Such a session needs the folder to
     * start, so its project was registered before that, and is found by one of
     * the two looks. It is too late then to keep the folder, but not to say so.
     *
     * Refuses too while an agent of the session may still be running: closing
     * goes on when it cannot end one, and that agent could be writing here.
     */
    const removeWorktree = Effect.fn("SessionActors.removeWorktree")(function* (
      sessionId: SessionId
    ) {
      const actor = yield* find(sessionId)
      yield* Effect.gen(function* () {
        const { projectId, checkout, closedAt } = yield* sessions.get(sessionId)
        if (closedAt === undefined) return yield* new SessionNotClosed({ sessionId })
        if (checkout.type !== "worktree" || checkout.removed) {
          return yield* new SessionHasNoWorktree({ sessionId })
        }
        // A session's project is never deleted, only marked removed.
        const project = yield* projects
          .getIncludingRemoved(projectId)
          .pipe(Effect.catchTag("ProjectNotFound", Effect.die))
        const [inside] = yield* projectsIn(checkout.path)
        if (inside !== undefined) {
          return yield* new WorktreeError({
            message: `The project "${inside.name}" is registered at ${inside.path}, in this worktree. Remove that project first.`
          })
        }
        yield* endLeftovers(actor).pipe(
          Effect.catchTag(["AgentError", "TimeoutError"], (error) =>
            Effect.logWarning(`Session ${sessionId}: its agent could not be ended`, error).pipe(
              Effect.andThen(
                new WorktreeError({
                  message:
                    "An agent of this session may still be running in the worktree, and could not be ended."
                })
              )
            )
          )
        )
        yield* checkouts.remove({ sessionId, projectPath: project.path, checkout })
        yield* locked(actor)(sessions.markWorktreeRemoved(sessionId))
        yield* Effect.gen(function* () {
          for (const { name, path } of yield* projectsIn(checkout.path)) {
            yield* log.append(sessionId, {
              sessionUpdate: "notice",
              severity: "warning",
              title: `The folder of the project "${name}" is gone`,
              description: `${path} was registered while this worktree, which it was in, was being removed. Remove that project.`
            })
          }
        }).pipe(
          locked(actor),
          // The worktree is gone and that is stored, so this did not fail.
          Effect.ignore({ log: true })
        )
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
            // Several at once, because ending what an agent left takes seconds.
            { discard: true, concurrency: 8 }
          )
        ),
        // Each session is also recovered when it is next used.
        Effect.ignore({ log: true })
      )

    // First, so that no agent of a killed Agent Manager goes on with a turn that
    // is settled here, or beside a new one.
    yield* eachOf(sessions.listWithRunningAgent, endLeftovers)
    yield* eachOf(sessions.listUnfinished, (actor) => locked(actor)(recoverIfCutOff(actor)))
    yield* eachOf(sessions.listWithUndispatched, kick)

    return {
      initialize,
      prompt,
      cancel,
      cancelWorkflowPrompt,
      close,
      setConfig,
      answer,
      answerQuestion,
      rename,
      removeWorktree
    }
  })
