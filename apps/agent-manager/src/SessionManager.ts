import {
  type WorkflowRunContext,
  type WorkflowStepOrigin,
  type AgentEvent,
  AgentCliMissing,
  AgentCliTooOld,
  type AgentDefaults,
  AgentError,
  type AgentKind,
  AgentNotLoggedIn,
  atLeast,
  type AgentOptions,
  type AgentStatus,
  type KnownCheckout,
  type ConfigId,
  type CreatedSession,
  type FirstPrompt,
  forgeItemRefOf,
  type IdempotencyKey,
  type InvalidConfigOption,
  type InvalidPermissionOption,
  type NotGitRepository,
  type PermissionAlreadyAnswered,
  type PermissionOutcome,
  type PermissionRequest,
  type PermissionRequestId,
  type PermissionRequestNotFound,
  type ProjectId,
  type ProjectNotFound,
  type Prompt,
  type InvalidQuestionAnswer,
  type QuestionAlreadyAnswered,
  type QuestionRequestNotFound,
  type QuestionRequestId,
  type QuestionRequest,
  type QuestionOutcome,
  type Session,
  type SessionClosed,
  type SessionConfig,
  type SessionHasNoWorktree,
  type SessionId,
  SessionIsChecker,
  type SessionListCursor,
  type SessionListUpdate,
  type SessionNotClosed,
  type SessionNotFound,
  type SessionUpdateEnvelope,
  type SessionUpdatePage,
  type SessionUpdateRange,
  type StoreError,
  type UserMessageId,
  type WorktreeError,
  type WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  RcMap,
  Semaphore,
  type Stream
} from "effect"
import { resolve } from "node:path"
import { AgentDefaultsStore } from "./AgentDefaultsStore.ts"
import type { AgentDriver } from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { eventPrompt, triggerPrompt } from "./AgentEvents.ts"
import { CheckerStore, turnPoint } from "./CheckerStore.ts"
import { startCoordinatorEvents } from "./CoordinatorEvents.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { matchesRepository } from "./PointerActions.ts"
import { pointersBetween } from "./Pointers.ts"
import { PermissionStore } from "./PermissionStore.ts"
import { QuestionStore } from "./QuestionStore.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { makeSessionActors } from "./SessionActors.ts"
import { judgeTouches, staleNoticeText } from "./StaleOverlap.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { type NewCheckerRun, SessionStore } from "./SessionStore.ts"
import { McpTokens } from "./McpTokens.ts"
import { Snapshots } from "./Snapshots.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { UpdateLog } from "./UpdateLog.ts"

export interface CreateSession {
  readonly projectId: ProjectId
  readonly agent: AgentKind
  readonly title?: string
  readonly firstPrompt?: FirstPrompt
  /** Default `worktree`. */
  readonly checkout?: KnownCheckout["type"]
  readonly model?: string
  /** Default: the engineer's own default for the agent, or else the driver's. */
  readonly mode?: string
  /**
   * Makes the session a checker (decision-review 0003): in the reporting
   * session's folder, which it shares, in the driver's `checkerMode`, and
   * attached to the workstream as a checker.
   */
  readonly checker?: NewChecker
  /**
   * Makes the session a run's, for its step. Its first prompt begins with
   * what started the run (workflows 0015).
   */
  readonly workflow?: { readonly step: WorkflowStepOrigin; readonly run: WorkflowRunContext }
}

/** What a checker session checks, and the folder it reads. */
export interface NewChecker extends NewCheckerRun {
  readonly turn: number
  readonly folder: string
}

const unconfirmed = { type: "failed", reason: "unconfirmed" } as const

/**
 * How long the snapshot at a session's start may take. It reads every file
 * of a shared checkout; one that takes longer leaves the first check without
 * a diff, and the session is not held up.
 */
export const snapshotTime = Duration.seconds(30)

/**
 * How long the next prompt waits for the Coordinator to say which touched
 * decisions are still approved (evidence-pointers-jira 0011).
 */
export const noticeWait = Duration.seconds(3)

const titleFrom = (prompt: Prompt) => {
  for (const block of prompt) {
    if (block.type !== "text") continue
    const first = block.text.split(/\r\n|[\r\n\u2028\u2029]/).find((line) => line.trim() !== "")
    if (first === undefined) continue
    // Cutting a UTF-16 string can leave half of one character at the end.
    return first
      .trim()
      .toWellFormed()
      .replaceAll("\0", "\uFFFD")
      .slice(0, 200)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd()
  }
  return "Untitled session"
}

/**
 * How long a list of models is kept before the agent is asked again: one from
 * the agent for a while, since a new login or version changes it, and a
 * fallback only briefly, since what kept the agent from answering may be gone.
 */
export const modelsKeptFor = Duration.minutes(5)
export const fallbackKeptFor = Duration.seconds(30)

/**
 * How long an agent's status is kept. Checking it runs the agent's CLI (Codex
 * starts an app-server), and every window asks at launch and on reconnecting;
 * a logout shows within this. Only a status that lets the agent start is kept:
 * one that says it is missing, too old or logged out is what the engineer is
 * fixing, so the next check (their "Check again") asks the agent again.
 */
export const statusKeptFor = Duration.seconds(30)

/** Whether a status lets the agent start a session: then it is kept. */
const ready = (status: AgentStatus) =>
  status.found && atLeast(status.version, status.requiredVersion) && status.loggedIn

interface KnownModels extends Pick<AgentOptions, "models" | "modelsFrom"> {
  /** On `elapsed`'s scale. */
  readonly until: number
}

/**
 * Milliseconds on a clock that only moves forward, for how long an answer is
 * kept: a correction of the wall clock must not keep it longer, or drop it.
 */
const elapsed = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n))

/**
 * Fails when the agent is known to be unable to start, before anything is
 * made for a session on it. `open` has the last word on the version: this
 * only compares the numbers in it.
 */
const checkAgent = Effect.fnUntraced(function* (driver: AgentDriver, status: AgentStatus) {
  const { kind: agent } = driver
  const { requiredVersion } = status
  if (!status.found) return yield* new AgentCliMissing({ agent, requiredVersion })
  if (!atLeast(status.version, requiredVersion)) {
    return yield* new AgentCliTooOld({ agent, foundVersion: status.version, requiredVersion })
  }
  if (!status.loggedIn) return yield* new AgentNotLoggedIn({ agent })
})

/**
 * The session, permission and question operations of `ClientManagerRpcs`, with its
 * success and error types. How sessions run is in `SessionActors.ts`.
 *
 * Building the layer recovers the sessions that the last Agent Manager left
 * mid-turn and runs the prompts it left waiting. Closing it ends every agent
 * process.
 */
export class SessionManager extends Context.Service<
  SessionManager,
  {
    agentStatus(agent: AgentKind): Effect.Effect<AgentStatus, AgentError>
    /**
     * The modes and models to offer for a session of the agent. The driver has
     * the modes. The models are asked of the agent, one caller at a time, and
     * kept for `modelsKeptFor`. When it cannot be asked, or takes longer than
     * an agent may take to start, the driver's fallback is given instead, and
     * kept for `fallbackKeptFor`: this fails only for an agent without a driver.
     */
    agentOptions(agent: AgentKind): Effect.Effect<AgentOptions, AgentError>
    /**
     * The mode of a new session that is created without one: the engineer's
     * choice, if the driver still offers it, or else the driver's own.
     */
    agentDefaults(agent: AgentKind): Effect.Effect<AgentDefaults, AgentError | StoreError>
    /**
     * Makes a mode the engineer's choice for the agent's new sessions. Any mode
     * of the driver's can be chosen, the ones that loosen permissions too: the
     * client says which those are (`AgentMode.loosens`), and the choice is the
     * engineer's (decision 0019). Sessions that exist keep their mode.
     */
    setAgentDefaultMode(
      agent: AgentKind,
      mode: string
    ): Effect.Effect<AgentDefaults, AgentError | InvalidConfigOption | StoreError>
    /**
     * In this order: the project, the config and the agent's status are
     * checked, the worktree is made, and the row is written last. If the row
     * cannot be written, the worktree is discarded. A first prompt is accepted
     * in the same transaction, once per key, and dispatched after the initial
     * workstream attempt.
     *
     * A caller that goes away during the checks creates nothing. From the
     * worktree on, the session is created whether or not anyone waits for it.
     */
    create(
      options: CreateSession
    ): Effect.Effect<
      CreatedSession,
      | ProjectNotFound
      | NotGitRepository
      | InvalidConfigOption
      | AgentCliMissing
      | AgentCliTooOld
      | AgentNotLoggedIn
      | AgentError
      | WorktreeError
      | StoreError
    >
    list(options?: {
      readonly projectId?: ProjectId | undefined
    }): Effect.Effect<ReadonlyArray<Session>, ProjectNotFound | StoreError>
    get(sessionId: SessionId): Effect.Effect<Session, SessionNotFound | StoreError>
    /**
     * Accepts a prompt, and returns once it is stored. It runs when the
     * prompts before it have. If the agent cannot start, the prompt is kept,
     * a `notice` says why, and the next prompt, config change or restart of
     * the Agent Manager tries again.
     */
    prompt(
      sessionId: SessionId,
      prompt: Prompt,
      idempotencyKey?: IdempotencyKey
    ): Effect.Effect<
      { readonly messageId: UserMessageId; readonly cursor: number },
      SessionNotFound | SessionClosed | StoreError
    >
    /**
     * Accepts an event for the session's agent (decision-review 0006, 0014):
     * a prompt of its own, written as one `<kunkodo-event>` element, with the
     * event as its origin. Once per key, as `prompt` is. A checker refuses
     * it, and so does a closed session, unless the key was used before.
     */
    sendEvent(
      sessionId: SessionId,
      event: Exclude<AgentEvent, { type: "unknown" }>,
      idempotencyKey: IdempotencyKey
    ): Effect.Effect<
      { readonly messageId: UserMessageId; readonly cursor: number },
      SessionNotFound | SessionClosed | SessionIsChecker | StoreError
    >
    workflowPrompt(
      sessionId: SessionId,
      prompt: Prompt,
      key: IdempotencyKey,
      origin: WorkflowStepOrigin
    ): Effect.Effect<
      { readonly messageId: UserMessageId; readonly cursor: number },
      SessionNotFound | SessionClosed | StoreError
    >
    cancelWorkflowPrompt(
      sessionId: SessionId,
      messageId: UserMessageId
    ): Effect.Effect<void, SessionNotFound | StoreError>
    /** Returns once the turn has ended. Does nothing when there is none. */
    cancel(sessionId: SessionId): Effect.Effect<void, SessionNotFound | SessionClosed | StoreError>
    /** Cancels, ends the agent process and closes the session for good. */
    close(sessionId: SessionId): Effect.Effect<Session, SessionNotFound | StoreError>
    /** Gives the session a title, and logs the change. */
    rename(
      sessionId: SessionId,
      title: string
    ): Effect.Effect<Session, SessionNotFound | StoreError>
    /** Applies to the next turn at the latest. */
    setConfig(
      sessionId: SessionId,
      configId: ConfigId,
      value: string
    ): Effect.Effect<
      Session,
      SessionNotFound | SessionClosed | InvalidConfigOption | AgentError | StoreError
    >
    /** See `UpdateFeed.subscribe`. */
    updates(
      sessionId: SessionId,
      afterCursor?: number
    ): Stream.Stream<SessionUpdateEnvelope, SessionNotFound | StoreError>
    readUpdates(
      sessionId: SessionId,
      range: SessionUpdateRange
    ): Effect.Effect<SessionUpdatePage, SessionNotFound | StoreError>
    answerPermission(
      requestId: PermissionRequestId,
      outcome: PermissionOutcome
    ): Effect.Effect<
      { readonly cursor: number },
      PermissionRequestNotFound | PermissionAlreadyAnswered | InvalidPermissionOption | StoreError
    >
    answerQuestion(
      requestId: QuestionRequestId,
      outcome: QuestionOutcome
    ): Effect.Effect<
      { readonly cursor: number },
      QuestionRequestNotFound | QuestionAlreadyAnswered | InvalidQuestionAnswer | StoreError
    >
    listPendingQuestions(
      sessionId: SessionId
    ): Effect.Effect<
      { readonly requests: ReadonlyArray<QuestionRequest> },
      SessionNotFound | StoreError
    >
    /** See `UpdateFeed.subscribeList`. */
    listUpdates(after?: SessionListCursor): Stream.Stream<SessionListUpdate, StoreError>
    listPendingPermissions(
      sessionId: SessionId
    ): Effect.Effect<ReadonlyArray<PermissionRequest>, SessionNotFound | StoreError>
    removeWorktree(
      sessionId: SessionId
    ): Effect.Effect<
      void,
      | SessionNotFound
      | SessionNotClosed
      | SessionHasNoWorktree
      | WorktreeHasUncommittedChanges
      | WorktreeError
      | StoreError
    >
  }
>()("kunkodo/agent-manager/SessionManager") {
  static readonly layerNoDeps = Layer.effect(
    SessionManager,
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const permissions = yield* PermissionStore
      const questions = yield* QuestionStore
      const ids = yield* IdGenerator
      const drivers = yield* AgentDrivers
      const checkouts = yield* SessionCheckouts
      const feed = yield* UpdateFeed
      const defaults = yield* AgentDefaultsStore
      const settings = yield* SessionSettings
      const coordinator = yield* CoordinatorConnection
      const snapshots = yield* Snapshots
      const checkerStore = yield* CheckerStore
      /**
       * A checker runs only once the Coordinator has attached it as one: its
       * check would be refused otherwise. Attaching again is idempotent, so a
       * checker that a crash or a lost answer left unattached is attached
       * before its first prompt (decision-review 0013).
       */
      const prepare = Effect.fnUntraced(function* (session: Session) {
        if (session.workflow !== undefined) {
          const creation = yield* sessions.findWorkflowCreation(session.workflow)
          if (Option.getOrUndefined(creation)?.workstream?.type === "attached") return
          const workstreamId = yield* sessions.workflowWorkstream(session.workflow)
          if (Option.isNone(workstreamId))
            return yield* new AgentError({
              agent: session.agent,
              message: "The workflow's workstream could not be found."
            })
          const outcome = yield* coordinator.start(
            session.id,
            {
              type: "existing",
              workstreamId: workstreamId.value
            },
            session.title ?? "Workflow"
          )
          if (outcome.type !== "attached")
            return yield* new AgentError({
              agent: session.agent,
              message: "The workflow session could not join its workstream."
            })
          yield* sessions.setWorkstreamStart(session.id, outcome)
          yield* feed.wake(session.id)
          return
        }
        if (session.checker === undefined) return
        const run = yield* checkerStore.run(session.id)
        if (Option.isNone(run) || run.value.attached) return
        const outcome = yield* coordinator.start(
          session.id,
          { type: "existing", workstreamId: session.checker.workstreamId },
          session.title ?? "Checker",
          "checker"
        )
        if (outcome.type !== "attached")
          return yield* new AgentError({
            agent: session.agent,
            message: `The checker could not be put in its workstream (${outcome.type === "failed" ? outcome.reason : "unknown"}), so it did not start.`
          })
        yield* checkerStore.markAttached(session.id)
      })
      const tokens = yield* McpTokens
      const capture = (
        sessionId: SessionId,
        checkout: KnownCheckout,
        point: string,
        committed = false
      ) =>
        snapshots.take(checkout.path, { committed }).pipe(
          Effect.interruptible,
          Effect.timeoutOption(snapshotTime),
          Effect.map(Option.getOrNull),
          Effect.catch((error) =>
            Effect.logWarning(`Session ${sessionId}: no snapshot at ${point}`, error).pipe(
              Effect.as(null)
            )
          )
        )

      const captureRefs = (folder: string) =>
        snapshots.remoteRefs(folder).pipe(
          Effect.interruptible,
          Effect.timeoutOption(snapshotTime),
          Effect.map(Option.getOrNull),
          Effect.catch((error) =>
            Effect.logWarning("Remote-tracking refs could not be read", error).pipe(Effect.as(null))
          )
        )

      const startTurn = Effect.fnUntraced(
        function* (sessionId: SessionId) {
          const { checker, checkout } = yield* sessions.get(sessionId)
          if (checker !== undefined || checkout.type === "unknown") return
          const turn = yield* tokens.turnOf(sessionId)
          const refs = yield* captureRefs(checkout.path)
          if (refs !== null) yield* checkerStore.savePushBaseline({ sessionId, turn }, refs)
        },
        Effect.ignore({ log: true })
      )

      /**
       * The files the turn changed since the previous boundary
       * (evidence-pointers-jira 0010): two trees, no files read. Never fails:
       * without them nothing is touched.
       */
      const changedSince = Effect.fnUntraced(
        function* (sessionId: SessionId, folder: string, turn: number, tree: string) {
          const before = yield* checkerStore.snapshot(
            sessionId,
            turn === 1 ? "start" : turnPoint(turn - 1)
          )
          const from = Option.getOrUndefined(before)?.tree
          if (from == null) return new Set<string>()
          return yield* snapshots
            .changedPaths(folder, from, tree)
            .pipe(
              Effect.interruptible,
              Effect.timeoutOption(snapshotTime),
              Effect.map(
                Option.match({ onNone: () => new Set<string>(), onSome: ({ paths }) => paths })
              )
            )
        },
        Effect.catch((error) =>
          Effect.logWarning("The files a turn changed could not be listed", error).pipe(
            Effect.as(new Set<string>())
          )
        )
      )

      // The Jira sites the engineer added, which the Coordinator knows. The
      // turn's end waits for them no longer than a prompt does for a notice,
      // and then goes by the last answer.
      let lastJiraSites: ReadonlySet<string> = new Set()
      const jiraSites = coordinator
        .manager((client) => client.ListJiraSites())
        .pipe(
          Effect.map(({ hosts }) => (lastJiraSites = new Set(hosts))),
          Effect.interruptible,
          Effect.timeout(noticeWait),
          Effect.catch((error) =>
            Effect.logWarning("The Jira sites the engineer added could not be read", error).pipe(
              Effect.map(() => lastJiraSites)
            )
          ),
          // A Coordinator from before the call refuses it as a defect.
          Effect.catchDefect(() => Effect.sync(() => lastJiraSites))
        )

      const checkTurn = Effect.fn("SessionManager.checkTurn")(
        function* (sessionId: SessionId, recovering: boolean) {
          const session = yield* sessions.get(sessionId)
          if (session.checker !== undefined || (recovering && session.state === "idle")) return
          yield* checkerStore.withDecisionWrites(
            sessionId,
            Effect.gen(function* () {
              const turn = yield* tokens.turnOf(sessionId)
              if (
                turn === 0 ||
                Option.isSome(yield* checkerStore.snapshot(sessionId, turnPoint(turn)))
              )
                return
              const logCursor = yield* log.latestCursor(sessionId)
              const captured =
                session.checkout.type === "unknown"
                  ? null
                  : yield* capture(sessionId, session.checkout, turnPoint(turn))
              const changed =
                captured === null || session.checkout.type === "unknown"
                  ? new Set<string>()
                  : yield* changedSince(sessionId, session.checkout.path, turn, captured.tree)
              // The checker's setting at this boundary decides its check.
              const { enabled } = yield* checkerStore.settings
              const observations = yield* pointersBetween(
                log,
                sessionId,
                turn,
                logCursor,
                jiraSites
              ).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("The turn's pointer calls could not be read", error).pipe(
                    Effect.as([])
                  )
                )
              )
              const pushes = observations.flatMap((observation) =>
                "directories" in observation ? [observation] : []
              )
              const before =
                pushes.length === 0
                  ? null
                  : yield* checkerStore
                      .pushBaseline({ sessionId, turn })
                      .pipe(
                        Effect.catch((error) =>
                          Effect.logWarning(
                            "The turn's push baseline could not be read",
                            error
                          ).pipe(Effect.as(null))
                        )
                      )
              const refs =
                before === null || session.checkout.type === "unknown"
                  ? null
                  : yield* captureRefs(session.checkout.path)
              const confirmed =
                before === null || refs === null || session.checkout.type === "unknown"
                  ? undefined
                  : yield* snapshots
                      .pushed(session.checkout.path, before, refs, pushes, captured?.head ?? null)
                      .pipe(
                        Effect.interruptible,
                        Effect.timeoutOption(snapshotTime),
                        Effect.map(Option.getOrUndefined),
                        Effect.catch((error) =>
                          Effect.logWarning("The turn's pushes could not be confirmed", error).pipe(
                            Effect.as(undefined)
                          )
                        )
                      )
              const repository =
                session.checkout.type === "unknown" ||
                !observations.some((observation) => "checkoutCandidate" in observation)
                  ? undefined
                  : yield* snapshots.checkoutRepository(session.checkout.path).pipe(
                      Effect.interruptible,
                      Effect.timeoutOption(snapshotTime),
                      Effect.map(Option.getOrUndefined),
                      Effect.orElseSucceed(() => undefined)
                    )
              const pointers = observations.flatMap((observation) => {
                if ("action" in observation) return [observation]
                if ("directories" in observation) return confirmed?.get(observation) ?? []
                if (
                  session.checkout.type === "unknown" ||
                  resolve(
                    observation.cwd ?? session.checkout.path,
                    ...observation.directoryChanges
                  ) !== session.checkout.path
                )
                  return []
                const pointer = observation.checkoutCandidate
                const item = forgeItemRefOf(pointer.link.target)
                return item !== undefined &&
                  repository !== undefined &&
                  matchesRepository(item, repository)
                  ? [pointer]
                  : []
              })
              yield* checkerStore.recordTurn(
                sessionId,
                turn,
                {
                  tree: captured?.tree ?? null,
                  head: captured?.head ?? null,
                  logCursor
                },
                enabled,
                changed,
                pointers
              )
            })
          )
        },
        Effect.ignore({ log: true })
      )

      /**
       * The stale notice for the session's next prompt (0011): the touches
       * not told yet, each judged by its workstream's log in the Coordinator,
       * those outside the session's current workstream marked. Each lookup
       * waits `noticeWait`; a touch without an answer in time, or whose
       * evidence is not written yet, is kept for the prompt after. Never
       * fails.
       */
      const notices = Effect.fnUntraced(
        function* (sessionId: SessionId) {
          const pending = yield* checkerStore.notices(sessionId)
          if (pending.length === 0) return undefined
          // Each touch in the workstream of the decisions it touched, as the
          // boundary kept it, each lookup with its own deadline: one that
          // does not answer in time keeps its own touches, and holds back
          // none of the others.
          const unanswered = { touched: [], resolved: [] }
          const byWorkstream = Map.groupBy(pending, ({ workstreamId }) => workstreamId)
          const lookups = Effect.forEach(
            byWorkstream,
            ([workstreamId, touches]) =>
              coordinator
                .manager((client) => client.ListEntries({ sessionId, workstreamId }))
                .pipe(
                  Effect.map(({ entries }) => judgeTouches(entries, sessionId, touches)),
                  // Gone: nothing in force to tell of it.
                  Effect.catchTag("WorkstreamNotFound", () =>
                    Effect.succeed({ touched: [], resolved: touches })
                  ),
                  Effect.timeoutOption(noticeWait),
                  Effect.map(Option.getOrElse(() => unanswered)),
                  Effect.catch((error) =>
                    Effect.logWarning(
                      `Session ${sessionId}: the stale notice of workstream ${workstreamId} waits`,
                      error
                    ).pipe(Effect.as(unanswered))
                  )
                ),
            { concurrency: "unbounded" }
          )
          // Where the session is now, to mark what it cannot supersede from
          // there; unknown without an answer in time.
          const current = coordinator
            .manager((client) => client.FindSessionWorkstream({ sessionId }))
            .pipe(
              Effect.map(({ workstream }) => workstream?.id ?? null),
              Effect.timeoutOption(noticeWait),
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined)
            )
          const [answered, workstreamId] = yield* Effect.all([lookups, current], {
            concurrency: "unbounded"
          })
          const resolved = answered.flatMap((answer) => answer.resolved)
          const told = checkerStore
            .clearNotices(sessionId, resolved)
            .pipe(Effect.ignore({ log: true }))
          const text = staleNoticeText(
            answered.flatMap((answer) => answer.touched),
            workstreamId
          )
          if (text !== undefined) return { text, given: told }
          // Nothing in force to tell of what was resolved: told, without a prompt.
          if (resolved.length > 0) yield* told
          return undefined
        },
        (effect, sessionId) =>
          effect.pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `Session ${sessionId}: the stale notice waits for the next prompt`,
                error
              ).pipe(Effect.as(undefined))
            )
          )
      )

      const actors = yield* makeSessionActors(prepare, checkTurn, notices, startTurn)
      const creating = yield* RcMap.make({ lookup: (_key: IdempotencyKey) => Semaphore.make(1) })
      const creatingCheckers = yield* RcMap.make({
        lookup: (_interval: string) => Semaphore.make(1)
      })

      const knownModels = new Map<AgentKind, KnownModels>()
      const asking = new Map<AgentKind, Semaphore.Semaphore>()
      const knownStatus = new Map<
        AgentKind,
        { readonly status: AgentStatus; readonly until: number }
      >()
      const checking = new Map<AgentKind, Semaphore.Semaphore>()
      /** Checks one caller at a time per agent, sharing the answer unless a fresh one is needed. */
      const checkStatus = Effect.fnUntraced(function* (driver: AgentDriver, fresh: boolean) {
        const agent = driver.kind
        const made = yield* Semaphore.make(1)
        const one = checking.get(agent) ?? made
        checking.set(agent, one)
        return yield* one.withPermit(
          Effect.gen(function* () {
            const known = knownStatus.get(agent)
            if (!fresh && known !== undefined && (yield* elapsed) < known.until) return known.status
            const status = yield* driver.status
            if (!ready(status)) {
              knownStatus.delete(agent)
              return status
            }
            const until = (yield* elapsed) + Duration.toMillis(statusKeptFor)
            knownStatus.set(agent, { status, until })
            return status
          })
        )
      })

      /** Per agent, the stale default mode that was last warned of. */
      const warnedStale = new Map<AgentKind, string>()
      /** The engineer's choice, unless this driver does not offer it (any more). */
      const defaultMode = Effect.fnUntraced(function* (driver: AgentDriver) {
        const chosen = yield* defaults.mode(driver.kind)
        if (Option.isNone(chosen)) return driver.defaultConfig.mode
        const mode = chosen.value
        return yield* driver.validateConfig({ ...driver.defaultConfig, mode }).pipe(
          Effect.as(mode),
          Effect.catchTag("InvalidConfigOption", () => {
            // Once, not on every read: nothing changes until the engineer
            // chooses again.
            if (warnedStale.get(driver.kind) === mode)
              return Effect.succeed(driver.defaultConfig.mode)
            warnedStale.set(driver.kind, mode)
            return Effect.logWarning(
              `The default mode "${mode}" is none of ${driver.kind}'s, so its own default is used`
            ).pipe(Effect.as(driver.defaultConfig.mode))
          })
        )
      })

      const agentDefaults = Effect.fn("SessionManager.agentDefaults")(function* (agent: AgentKind) {
        const driver = yield* drivers.get(agent)
        const found: AgentDefaults = {
          mode: yield* defaultMode(driver),
          standardMode: driver.defaultConfig.mode
        }
        return found
      })

      const setAgentDefaultMode = Effect.fn("SessionManager.setAgentDefaultMode")(function* (
        agent: AgentKind,
        mode: string
      ) {
        const driver = yield* drivers.get(agent)
        yield* driver.validateConfig({ ...driver.defaultConfig, mode })
        // What this call stored, whatever another one stores a moment later.
        const chosen: AgentDefaults = {
          mode: yield* defaults.setMode(agent, mode),
          standardMode: driver.defaultConfig.mode
        }
        return chosen
      })

      const askForModels = Effect.fnUntraced(function* (driver: AgentDriver) {
        const known = knownModels.get(driver.kind)
        if (known !== undefined && (yield* elapsed) < known.until) return known
        const models = yield* driver.listModels.pipe(
          Effect.timeoutOption(settings.startTimeout),
          Effect.map(Option.getOrUndefined),
          Effect.catchTag("AgentError", (error) =>
            Effect.logWarning(`${driver.kind} did not list its models: ${error.message}`).pipe(
              Effect.as(undefined)
            )
          )
        )
        // From the answer on, not from the question: giving up on an agent
        // takes longer than a fallback is kept for.
        const now = yield* elapsed
        const answered: KnownModels =
          models === undefined
            ? {
                models: driver.fallbackModels,
                modelsFrom: "fallback",
                until: now + Duration.toMillis(fallbackKeptFor)
              }
            : { models, modelsFrom: "agent", until: now + Duration.toMillis(modelsKeptFor) }
        knownModels.set(driver.kind, answered)
        return answered
      })

      const agentOptions = Effect.fn("SessionManager.agentOptions")(function* (agent: AgentKind) {
        const driver = yield* drivers.get(agent)
        // Made first, so that nothing comes between looking one up and keeping
        // it: two callers would each have their own, and each start a listing.
        const made = yield* Semaphore.make(1)
        const one = asking.get(agent) ?? made
        asking.set(agent, one)
        const { models, modelsFrom } = yield* one.withPermit(askForModels(driver))
        const options: AgentOptions = { modes: driver.modes, models, modelsFrom }
        return options
      })

      /**
       * The folder as the session starts, for the diff at its first checked turn
       * (decision-review 0011). A worktree just made has only what HEAD has.
       * Never fails: without one, that diff is unavailable.
       */
      const snapshotStart = Effect.fnUntraced(
        function* (sessionId: SessionId, checkout: KnownCheckout) {
          const captured = yield* capture(
            sessionId,
            checkout,
            "start",
            checkout.type === "worktree"
          )
          yield* checkerStore.recordSnapshot(sessionId, "start", {
            tree: captured?.tree ?? null,
            head: captured?.head ?? null,
            logCursor: 0
          })
        },
        Effect.ignore({ log: true })
      )

      const createNew = Effect.fn("SessionManager.createNew")(function* (options: CreateSession) {
        const {
          projectId,
          agent,
          firstPrompt,
          checkout: type = "worktree",
          model,
          checker,
          workflow
        } = options
        const { path: projectPath } = yield* projects.get(projectId)
        const driver = yield* drivers.get(agent)
        const mode = checker === undefined ? options.mode : driver.checkerMode
        const config: SessionConfig = {
          ...driver.defaultConfig,
          ...(model === undefined ? {} : { model }),
          mode: mode ?? (yield* defaultMode(driver))
        }
        yield* driver.validateConfig(config)
        // Fresh, not kept: the engineer may just have installed or logged in.
        yield* checkAgent(driver, yield* checkStatus(driver, true))
        const id = yield* ids.sessionId
        // A checker's prompt is the Agent Manager's, so its title is too.
        const title =
          firstPrompt === undefined || checker !== undefined
            ? options.title
            : titleFrom(firstPrompt.prompt)
        const choice = firstPrompt?.workstream
        const wantsWorkstream = choice !== undefined && choice.type !== "none"
        const first =
          firstPrompt === undefined
            ? undefined
            : {
                prompt: (workflow === undefined
                  ? firstPrompt.prompt
                  : [
                      { type: "text", text: triggerPrompt(workflow.run) },
                      ...firstPrompt.prompt
                    ]) satisfies Prompt,
                idempotencyKey: firstPrompt.idempotencyKey,
                messageId: yield* ids.userMessageId,
                workstream: wantsWorkstream ? unconfirmed : null
              }
        const createLocal = Effect.gen(function* () {
          // A checker reads the reporting session's folder, and makes none.
          const { checkout, hookFailure, discard } =
            checker === undefined
              ? yield* checkouts.create({ sessionId: id, projectPath, type })
              : {
                  checkout: { type: "shared", path: checker.folder } as const,
                  hookFailure: undefined,
                  discard: Effect.void
                }
          const session = yield* sessions
            .create(
              {
                id,
                projectId,
                agent,
                checkout,
                config,
                ...(title === undefined ? {} : { title })
              },
              first,
              checker,
              workflow && { step: workflow.step, trigger: workflow.run.trigger }
            )
            .pipe(Effect.onError(() => discard))
          yield* feed.wake(id)
          if (checker === undefined) yield* snapshotStart(id, checkout)
          if (hookFailure === undefined) return session
          // The session exists by now, so nothing here may fail its creation.
          return yield* log
            .append(id, {
              sessionUpdate: "notice",
              severity: "warning",
              title: "The repository's post-checkout hook failed",
              description: hookFailure
            })
            .pipe(
              Effect.andThen(feed.wake(id)),
              Effect.andThen(sessions.get(id)),
              Effect.orElseSucceed(() => session)
            )
        })
        if (first === undefined) {
          return yield* createLocal.pipe(Effect.uninterruptible)
        }
        return yield* actors.initialize(
          id,
          Effect.gen(function* () {
            const session = yield* createLocal
            if (!wantsWorkstream) return session
            // The local transaction has committed. Bound and interrupt the
            // remote attempt independently, leaving the durable fallback if it
            // is cut off before we get an answer.
            const outcome = yield* coordinator
              .start(
                id,
                choice,
                title ?? "Untitled session",
                checker === undefined ? undefined : "checker"
              )
              .pipe(Effect.interruptible)
            if (checker !== undefined && outcome.type === "attached")
              yield* checkerStore.markAttached(id).pipe(Effect.ignore({ log: true }))
            const workstream = yield* sessions.setWorkstreamStart(id, outcome).pipe(
              Effect.as(outcome),
              Effect.catchTag("StoreError", () => Effect.succeed(unconfirmed))
            )
            // The list's summary carries the outcome too.
            yield* feed.wake(id)
            return { ...session, workstream }
          })
        )
      })

      const create = Effect.fn("SessionManager.create")(function* (options: CreateSession) {
        const { checker, workflow } = options
        // One checker per session, workstream and turn, independent of client keys.
        if (checker !== undefined)
          return yield* Effect.gen(function* () {
            const { reportingSessionId, workstreamId, turn } = checker
            const lock = yield* RcMap.get(
              creatingCheckers,
              `${reportingSessionId}:${workstreamId}:${turn}`
            )
            return yield* lock.withPermit(
              Effect.gen(function* () {
                const prior = yield* sessions.findChecker(reportingSessionId, workstreamId, turn)
                return Option.isSome(prior) ? prior.value : yield* createNew(options)
              })
            )
          }).pipe(Effect.scoped)
        if (workflow !== undefined) {
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const lock = yield* RcMap.get(creating, JSON.stringify(workflow.step))
              return yield* lock.withPermit(
                Effect.gen(function* () {
                  const prior = yield* sessions.findWorkflowCreation(workflow.step)
                  return Option.isSome(prior) ? prior.value : yield* createNew(options)
                })
              )
            })
          )
        }
        const key = options.firstPrompt?.idempotencyKey
        if (key === undefined) return yield* createNew(options)
        return yield* Effect.gen(function* () {
          const lock = yield* RcMap.get(creating, key)
          return yield* lock.withPermit(
            Effect.gen(function* () {
              const prior = yield* sessions.findCreation(key)
              return Option.isSome(prior) ? prior.value : yield* createNew(options)
            })
          )
        }).pipe(Effect.scoped)
      })

      const list = Effect.fn("SessionManager.list")(function* (options?: {
        readonly projectId?: ProjectId | undefined
      }) {
        if (options?.projectId !== undefined) yield* projects.getIncludingRemoved(options.projectId)
        return yield* sessions.list(options)
      })

      const listPendingQuestions = Effect.fn("SessionManager.listPendingQuestions")(function* (
        sessionId: SessionId
      ) {
        yield* sessions.get(sessionId)
        return { requests: yield* questions.listPending(sessionId) }
      })

      const listPendingPermissions = Effect.fn("SessionManager.listPendingPermissions")(function* (
        sessionId: SessionId
      ) {
        yield* sessions.get(sessionId)
        return yield* permissions.listPending(sessionId)
      })

      const sendEvent = Effect.fn("SessionManager.sendEvent")(function* (
        sessionId: SessionId,
        event: Exclude<AgentEvent, { type: "unknown" }>,
        idempotencyKey: IdempotencyKey
      ) {
        const session = yield* sessions.get(sessionId)
        if (session.checker !== undefined) return yield* new SessionIsChecker({ sessionId })
        return yield* actors.prompt(
          sessionId,
          [{ type: "text", text: eventPrompt(event) }],
          // Its key counts among events only (`KeyScope`).
          idempotencyKey,
          { type: "event", event }
        )
      })

      const recordClosure = yield* startCoordinatorEvents(sendEvent)
      const close = Effect.fn("SessionManager.close")(function* (sessionId: SessionId) {
        // A close can commit even if reading the closed session fails.
        const notify = Effect.gen(function* () {
          if (yield* sessions.isClosed(sessionId)) yield* recordClosure(sessionId)
        }).pipe(
          Effect.catchTag("SessionNotFound", () => Effect.void),
          Effect.ignore({ log: true })
        )
        return yield* actors.close(sessionId).pipe(Effect.ensuring(notify))
      })

      const agentStatus = Effect.fn("SessionManager.agentStatus")(function* (agent: AgentKind) {
        const driver = yield* drivers.get(agent)
        return yield* checkStatus(driver, false)
      })

      return SessionManager.of({
        agentStatus,
        agentOptions,
        agentDefaults,
        setAgentDefaultMode,
        create,
        list,
        get: sessions.get,
        prompt: (sessionId, prompt, idempotencyKey) =>
          actors.prompt(sessionId, prompt, idempotencyKey),
        sendEvent,
        cancel: actors.cancel,
        workflowPrompt: (sessionId, prompt, key, step) =>
          actors.prompt(sessionId, prompt, key, { type: "workflow", step }),
        cancelWorkflowPrompt: actors.cancelWorkflowPrompt,
        close,
        rename: actors.rename,
        setConfig: actors.setConfig,
        updates: feed.subscribe,
        readUpdates: log.readPage,
        answerPermission: actors.answer,
        listUpdates: feed.subscribeList,
        listPendingPermissions,
        answerQuestion: actors.answerQuestion,
        listPendingQuestions,
        removeWorktree: actors.removeWorktree
      })
    })
  )

  /**
   * Needs the stores, the ids, the drivers, the checkouts, the snapshots and
   * the settings. Gives its `UpdateFeed` too, for the checker.
   */
  static readonly layer = SessionManager.layerNoDeps.pipe(Layer.provideMerge(UpdateFeed.layer))
}
