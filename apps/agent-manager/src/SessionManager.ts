import {
  AgentCliMissing,
  AgentCliTooOld,
  type AgentError,
  type AgentKind,
  AgentNotLoggedIn,
  type AgentStatus,
  type KnownCheckout,
  type ConfigId,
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
  type Session,
  type SessionClosed,
  type SessionConfig,
  type SessionHasNoWorktree,
  type SessionId,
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
import { Context, Effect, Layer, type Stream } from "effect"
import type { AgentDriver } from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { PermissionStore } from "./PermissionStore.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { makeSessionActors } from "./SessionActors.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionStore } from "./SessionStore.ts"
import { UpdateFeed } from "./UpdateFeed.ts"
import { UpdateLog } from "./UpdateLog.ts"

export interface CreateSession {
  readonly projectId: ProjectId
  readonly agent: AgentKind
  readonly title?: string
  /** Default `worktree`. */
  readonly checkout?: KnownCheckout["type"]
  readonly model?: string
  readonly mode?: string
}

/**
 * Fails when the agent is known to be unable to start, before anything is
 * made for a session on it. `open` has the last word on the version: this
 * only compares the numbers in it.
 */
const checkAgent = Effect.fnUntraced(function* (driver: AgentDriver) {
  const { kind: agent } = driver
  const status = yield* driver.status
  const { requiredVersion } = status
  if (!status.found) return yield* new AgentCliMissing({ agent, requiredVersion })
  if (status.version.localeCompare(requiredVersion, "en", { numeric: true }) < 0) {
    return yield* new AgentCliTooOld({ agent, foundVersion: status.version, requiredVersion })
  }
  if (!status.loggedIn) return yield* new AgentNotLoggedIn({ agent })
})

/**
 * The session and permission operations of `ClientManagerRpcs`, with its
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
     * In this order: the project, the config and the agent's status are
     * checked, the worktree is made, and the row is written last. If the row
     * cannot be written, the worktree is discarded. The agent is not started
     * until the first prompt.
     *
     * A caller that goes away during the checks creates nothing. From the
     * worktree on, the session is created whether or not anyone waits for it.
     */
    create(
      options: CreateSession
    ): Effect.Effect<
      Session,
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
      { readonly messageId: UserMessageId },
      SessionNotFound | SessionClosed | StoreError
    >
    /** Returns once the turn has ended. Does nothing when there is none. */
    cancel(sessionId: SessionId): Effect.Effect<void, SessionNotFound | SessionClosed | StoreError>
    /** Cancels, ends the agent process and closes the session for good. */
    close(sessionId: SessionId): Effect.Effect<Session, SessionNotFound | StoreError>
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
      void,
      PermissionRequestNotFound | PermissionAlreadyAnswered | InvalidPermissionOption | StoreError
    >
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
      const ids = yield* IdGenerator
      const drivers = yield* AgentDrivers
      const checkouts = yield* SessionCheckouts
      const feed = yield* UpdateFeed
      const actors = yield* makeSessionActors

      const create = Effect.fn("SessionManager.create")(function* (options: CreateSession) {
        const { projectId, agent, title, checkout: type = "worktree", model, mode } = options
        const { path: projectPath } = yield* projects.get(projectId)
        const driver = yield* drivers.get(agent)
        const config: SessionConfig = {
          ...driver.defaultConfig,
          ...(model === undefined ? {} : { model }),
          ...(mode === undefined ? {} : { mode })
        }
        yield* driver.validateConfig(config)
        yield* checkAgent(driver)
        const id = yield* ids.sessionId
        return yield* Effect.gen(function* () {
          const { checkout, hookFailure, discard } = yield* checkouts.create({
            sessionId: id,
            projectPath,
            type
          })
          const session = yield* sessions
            .create({
              id,
              projectId,
              agent,
              checkout,
              config,
              ...(title === undefined ? {} : { title })
            })
            .pipe(Effect.onError(() => discard))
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
        }).pipe(Effect.uninterruptible)
      })

      const list = Effect.fn("SessionManager.list")(function* (options?: {
        readonly projectId?: ProjectId | undefined
      }) {
        if (options?.projectId !== undefined) yield* projects.getIncludingRemoved(options.projectId)
        return yield* sessions.list(options)
      })

      const listPendingPermissions = Effect.fn("SessionManager.listPendingPermissions")(function* (
        sessionId: SessionId
      ) {
        yield* sessions.get(sessionId)
        return yield* permissions.listPending(sessionId)
      })

      const agentStatus = Effect.fn("SessionManager.agentStatus")(function* (agent: AgentKind) {
        const driver = yield* drivers.get(agent)
        return yield* driver.status
      })

      return SessionManager.of({
        agentStatus,
        create,
        list,
        get: sessions.get,
        prompt: actors.prompt,
        cancel: actors.cancel,
        close: actors.close,
        setConfig: actors.setConfig,
        updates: feed.subscribe,
        readUpdates: log.readPage,
        answerPermission: actors.answer,
        listPendingPermissions,
        removeWorktree: actors.removeWorktree
      })
    })
  )

  /** Needs the stores, the ids, the drivers, the checkouts and the settings. */
  static readonly layer = SessionManager.layerNoDeps.pipe(Layer.provide(UpdateFeed.layer))
}
