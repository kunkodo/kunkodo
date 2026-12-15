import {
  AgentKind,
  Checkout,
  DisplayName,
  ProjectId,
  ProjectNotFound,
  type Session,
  SessionClosed,
  SessionConfig,
  SessionHasNoWorktree,
  SessionId,
  SessionNotClosed,
  SessionNotFound,
  SessionState,
  type SessionUpdate,
  type SessionUpdateEnvelope,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { type DroppedPrompts, internalError, makeSessionLog, ownTransaction } from "./SessionLog.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

/** What `create` takes. A session starts idle and open. */
export const NewSession = Schema.Struct({
  id: SessionId,
  projectId: ProjectId,
  agent: AgentKind,
  title: Schema.optionalKey(DisplayName),
  checkout: Checkout,
  config: SessionConfig
})
export type NewSession = typeof NewSession.Type

/**
 * What a driver needs to pick a session up again. No field is part of the
 * public `Session`, and none leaves the Agent Manager.
 */
export const SessionResumeState = Schema.Struct({
  /**
   * The driver's own id for the session (the Agent SDK's `session_id`,
   * Codex's `threadId`, decision 0007). Null until the driver reports one,
   * and again once the agent has lost that session.
   */
  nativeSessionId: Schema.NullOr(Schema.NonEmptyString),
  /**
   * When a restart found the session mid-turn. Null once the agent has been
   * told that it was restarted and may have lost work.
   */
  interruptedAt: Schema.NullOr(Timestamp),
  /**
   * When the agent was found to have lost its own record of the session. Null
   * once the agent has been told that there is a conversation it cannot see.
   */
  memoryLostAt: Schema.NullOr(Timestamp)
})
export type SessionResumeState = typeof SessionResumeState.Type

/** A session after a change, and the updates to publish for it. */
export interface SessionChange {
  readonly session: Session
  /** In cursor order. Empty when the session already was as asked. */
  readonly envelopes: ReadonlyArray<SessionUpdateEnvelope>
}

// SQLite uses NULL for missing fields and TEXT for JSON columns.
const SessionRow = Schema.Struct({
  id: SessionId,
  projectId: ProjectId,
  agent: AgentKind,
  title: Schema.NullOr(DisplayName),
  checkout: Schema.fromJsonString(Checkout),
  state: SessionState,
  closedAt: Schema.NullOr(Timestamp),
  headCursor: Schema.Natural,
  config: Schema.fromJsonString(SessionConfig),
  createdAt: Timestamp,
  updatedAt: Timestamp
})
type SessionRow = typeof SessionRow.Type

const toSession = ({ title, closedAt, ...row }: SessionRow): Session => ({
  ...row,
  ...(title === null ? {} : { title }),
  ...(closedAt === null ? {} : { closedAt })
})

const toRow = (session: Session): SessionRow => ({
  ...session,
  title: session.title ?? null,
  closedAt: session.closedAt ?? null
})

const unchanged = (session: Session): SessionChange => ({ session, envelopes: [] })

const Found = Schema.Struct({ found: Schema.Literal(1) })

const IdRow = Schema.Struct({ id: SessionId })

const memoryLost: SessionUpdate = {
  sessionUpdate: "notice",
  severity: "warning",
  title: "The agent no longer remembers this session",
  description:
    "Its own record of the conversation is gone, so it starts again without it. The transcript and the files are not affected."
}

const cutOff: SessionUpdate = {
  sessionUpdate: "state_update",
  state: "idle",
  stopReason: "error",
  error: {
    code: internalError,
    message:
      "The Agent Manager stopped during this turn. Some of its work may be lost, and the agent may not have seen the last prompt."
  }
}

const found = <A>(sessionId: SessionId, row: Option.Option<A>) =>
  Effect.fromOption(row).pipe(Effect.mapError(() => new SessionNotFound({ sessionId })))

/**
 * Sessions, in the Agent Manager's database. Rows are never deleted: a
 * closed session keeps its record and its transcript.
 *
 * A change to what clients see (config, title, closing, checkout) appends the
 * update that announces it to the session's log in the same transaction, and
 * returns it to be published. A session's `state` works the other way round:
 * appending a `state_update` to the `UpdateLog` sets it. Either way the row
 * and the transcript cannot disagree.
 *
 * As in `UpdateLog`, those changes are committed when they return, and die if
 * they are called inside a transaction.
 */
export class SessionStore extends Context.Service<
  SessionStore,
  {
    /**
     * Inserts an idle, open session. Fails with `ProjectNotFound` when the
     * project is missing or removed; the check and the insert are one
     * transaction, as is removing a project, so neither can slip past the
     * other.
     */
    create(session: NewSession): Effect.Effect<Session, ProjectNotFound | StoreError>
    get(sessionId: SessionId): Effect.Effect<Session, SessionNotFound | StoreError>
    /**
     * Every session, or one project's, oldest first. Closed ones included.
     * A row that cannot be read is left out.
     */
    list(options?: {
      readonly projectId?: ProjectId | undefined
    }): Effect.Effect<ReadonlyArray<Session>, StoreError>
    /**
     * Replaces the given config options, leaves the others alone, and logs a
     * `config_option_update` with the whole config.
     */
    setConfig(
      sessionId: SessionId,
      config: Partial<SessionConfig>
    ): Effect.Effect<SessionChange, SessionNotFound | SessionClosed | StoreError>
    /** Logs a `session_info_update`. */
    setTitle(
      sessionId: SessionId,
      title: string
    ): Effect.Effect<SessionChange, SessionNotFound | StoreError>
    /**
     * Closes the session for good: drops its undispatched prompts, with the
     * notice that says so, sets `closedAt` and logs a `session_info_update`.
     * Closing a closed session changes nothing.
     *
     * Call it last. In order: stop accepting and dispatching prompts for the
     * session in memory, `UpdateLog.dropUndispatched`, interrupt the turn,
     * cancel its pending permission requests, end the agent process, and only
     * then this. Dropping the prompts first is what keeps them from running:
     * a turn that ends with prompts still waiting is followed by the next one,
     * even after a crash on the way here. Once they are dropped, a crash
     * leaves an idle, open session with nothing to run, to be closed again.
     *
     * Writes by id, so a session whose row cannot be read is closed all the
     * same, which lets its project be removed. It then fails with
     * `StoreError`, having no session to return.
     */
    close(
      sessionId: SessionId
    ): Effect.Effect<SessionChange & DroppedPrompts, SessionNotFound | StoreError>
    /**
     * Records that the worktree is gone and logs a `session_info_update`.
     * Only a closed session with an existing worktree can lose it.
     */
    markWorktreeRemoved(
      sessionId: SessionId
    ): Effect.Effect<
      SessionChange,
      SessionNotFound | SessionNotClosed | SessionHasNoWorktree | StoreError
    >
    setNativeSessionId(
      sessionId: SessionId,
      nativeSessionId: string
    ): Effect.Effect<void, SessionNotFound | StoreError>
    resumeState(
      sessionId: SessionId
    ): Effect.Effect<SessionResumeState, SessionNotFound | StoreError>
    /**
     * Whether the session is closed. Reads nothing else of it, so it also
     * answers for a session whose row cannot be read.
     */
    isClosed(sessionId: SessionId): Effect.Effect<boolean, SessionNotFound | StoreError>
    /**
     * The ids of the open sessions that are not idle. When the Agent Manager
     * starts, these are the sessions that were running a turn, or waiting on a
     * permission request, when the last process ended. That includes a turn
     * whose prompt was dispatched and may never have reached the agent. Call
     * `recover` for each.
     *
     * Ids, read without the rest of the row, so that a session that cannot be
     * read is recovered too. That also goes for the next list.
     */
    readonly listUnfinished: Effect.Effect<ReadonlyArray<SessionId>, StoreError>
    /**
     * The ids of the open sessions with accepted prompts that were never
     * handed to the agent. On startup, once the unfinished sessions are
     * recovered, call `UpdateLog.dispatchNext` for each, so a restart loses no
     * accepted prompt.
     */
    readonly listWithUndispatched: Effect.Effect<ReadonlyArray<SessionId>, StoreError>
    /**
     * Settles a session whose turn was cut off, in one transaction: marks it
     * interrupted, so that the agent is told when it is next resumed, however
     * many restarts later; answers its pending permission requests
     * `cancelled`; and ends the turn with an error that tells the user. Works
     * by id, as `close` does. Returns the updates to publish, none when the
     * session is idle.
     *
     * Only for a session that has no turn running.
     */
    recover(
      sessionId: SessionId
    ): Effect.Effect<ReadonlyArray<SessionUpdateEnvelope>, SessionNotFound | StoreError>
    /**
     * Records that the agent lost its own record of the session: forgets the
     * native session id, marks the session so that the agent is told once it
     * has a new one, however many attempts and restarts later, and logs a
     * notice for the user, in one transaction. Returns the notice to publish.
     */
    loseMemory(
      sessionId: SessionId
    ): Effect.Effect<SessionUpdateEnvelope, SessionNotFound | StoreError>
    /**
     * Call once a turn that carried them has started: clears the marks that a
     * turn was cut off and that the agent lost its memory.
     */
    markAgentTold(sessionId: SessionId): Effect.Effect<void, SessionNotFound | StoreError>
    /**
     * The kind of agent of which processes may still run for the session, open
     * or closed, or null. Set it before one is started, and set null once none
     * is left. Reads and writes nothing else of the session, as `isClosed` does.
     */
    runningAgent(
      sessionId: SessionId
    ): Effect.Effect<AgentKind | null, SessionNotFound | StoreError>
    setRunningAgent(
      sessionId: SessionId,
      agent: AgentKind | null
    ): Effect.Effect<void, SessionNotFound | StoreError>
    /** The ids of the sessions that have one, closed ones included. */
    readonly listWithRunningAgent: Effect.Effect<ReadonlyArray<SessionId>, StoreError>
  }
>()("kunkodo/agent-manager/SessionStore") {
  static readonly layer = Layer.effect(
    SessionStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const log = makeSessionLog(sql)
      const committed = ownTransaction(sql)

      // The (session_id, cursor) primary key gives one indexed lookup per
      // session. The head and the session row share the same SQLite snapshot.
      const columns = sql`
        id, project_id AS "projectId", agent, title, checkout, state, closed_at AS "closedAt", config,
        COALESCE((SELECT MAX(u.cursor) FROM session_updates u WHERE u.session_id = sessions.id), 0) AS "headCursor",
        created_at AS "createdAt", updated_at AS "updatedAt"
      `

      const findLiveProject = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: Found,
        execute: (id) =>
          sql`SELECT 1 AS found FROM projects WHERE id = ${id} AND removed_at IS NULL`
      })

      // Returns the row as stored, not the caller's input.
      const insertRow = SqlSchema.findOne({
        Request: SessionRow,
        Result: SessionRow,
        execute: (row) =>
          sql`
            INSERT INTO sessions
              (id, project_id, agent, title, checkout, state, closed_at, config, created_at, updated_at)
            VALUES
              (${row.id}, ${row.projectId}, ${row.agent}, ${row.title}, ${row.checkout},
               ${row.state}, ${row.closedAt}, ${row.config}, ${row.createdAt}, ${row.updatedAt})
            RETURNING ${columns}
          `
      })

      // `state` is left out: only the update log writes it.
      const updateRow = SqlSchema.void({
        Request: SessionRow,
        execute: (row) =>
          sql`
            UPDATE sessions
            SET title = ${row.title}, checkout = ${row.checkout}, closed_at = ${row.closedAt},
                config = ${row.config}, updated_at = ${row.updatedAt}
            WHERE id = ${row.id}
          `
      })

      const find = SqlSchema.findOneOption({
        Request: SessionId,
        Result: SessionRow,
        execute: (id) => sql`SELECT ${columns} FROM sessions WHERE id = ${id}`
      })

      const findAll = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Unknown,
        execute: () => sql`SELECT ${columns} FROM sessions ORDER BY created_at, id`
      })

      const findByProject = SqlSchema.findAll({
        Request: ProjectId,
        Result: Schema.Unknown,
        execute: (projectId) =>
          sql`
            SELECT ${columns} FROM sessions
            WHERE project_id = ${projectId}
            ORDER BY created_at, id
          `
      })

      const findUnfinished = SqlSchema.findAll({
        Request: Schema.Void,
        Result: IdRow,
        execute: () =>
          sql`
            SELECT id FROM sessions
            WHERE closed_at IS NULL AND state <> 'idle'
            ORDER BY created_at, id
          `
      })

      const findWithUndispatched = SqlSchema.findAll({
        Request: Schema.Void,
        Result: IdRow,
        execute: () =>
          sql`
            SELECT id FROM sessions
            WHERE closed_at IS NULL AND EXISTS (
              SELECT 1 FROM prompts p
              WHERE p.session_id = sessions.id
                AND p.dispatched_at IS NULL AND p.dropped_at IS NULL
            )
            ORDER BY created_at, id
          `
      })

      const findResumeState = SqlSchema.findOneOption({
        Request: SessionId,
        Result: SessionResumeState,
        execute: (id) =>
          sql`
            SELECT native_session_id AS "nativeSessionId", interrupted_at AS "interruptedAt",
                   memory_lost_at AS "memoryLostAt"
            FROM sessions WHERE id = ${id}
          `
      })

      // Each of these returns the row's id, so a missing session shows as no
      // row and not as a silent no-op.
      const updateNativeSessionId = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: SessionId, nativeSessionId: Schema.NonEmptyString }),
        Result: IdRow,
        execute: ({ id, nativeSessionId }) =>
          sql`
            UPDATE sessions SET native_session_id = ${nativeSessionId}
            WHERE id = ${id} RETURNING id
          `
      })

      // Keeps the first time, if the agent was not told of an earlier turn.
      const updateInterrupted = SqlSchema.void({
        Request: Schema.Struct({ id: SessionId, at: Timestamp }),
        execute: ({ id, at }) =>
          sql`
            UPDATE sessions SET interrupted_at = COALESCE(interrupted_at, ${at})
            WHERE id = ${id}
          `
      })

      const updateClosed = SqlSchema.void({
        Request: Schema.Struct({ id: SessionId, at: Timestamp }),
        execute: ({ id, at }) =>
          sql`UPDATE sessions SET closed_at = ${at}, updated_at = ${at} WHERE id = ${id}`
      })

      // What can be told about any session, whatever else is in its row.
      const findStatus = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ idle: Schema.Literals([0, 1]), closed: Schema.Literals([0, 1]) }),
        execute: (id) =>
          sql`
            SELECT state = 'idle' AS idle, closed_at IS NOT NULL AS closed
            FROM sessions WHERE id = ${id}
          `
      })

      // Keeps the first time, as `updateInterrupted` does.
      const updateMemoryLost = SqlSchema.void({
        Request: Schema.Struct({ id: SessionId, at: Timestamp }),
        execute: ({ id, at }) =>
          sql`
            UPDATE sessions
            SET native_session_id = NULL, memory_lost_at = COALESCE(memory_lost_at, ${at})
            WHERE id = ${id}
          `
      })

      const updateTold = SqlSchema.findOneOption({
        Request: SessionId,
        Result: IdRow,
        execute: (id) =>
          sql`
            UPDATE sessions SET interrupted_at = NULL, memory_lost_at = NULL
            WHERE id = ${id} RETURNING id
          `
      })

      const findRunningAgent = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ agent: Schema.NullOr(AgentKind) }),
        execute: (id) => sql`SELECT running_agent AS agent FROM sessions WHERE id = ${id}`
      })

      const updateRunningAgent = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: SessionId, agent: Schema.NullOr(AgentKind) }),
        Result: IdRow,
        execute: ({ id, agent }) =>
          sql`UPDATE sessions SET running_agent = ${agent} WHERE id = ${id} RETURNING id`
      })

      const findWithRunningAgent = SqlSchema.findAll({
        Request: Schema.Void,
        Result: IdRow,
        execute: () =>
          sql`SELECT id FROM sessions WHERE running_agent IS NOT NULL ORDER BY created_at, id`
      })

      const load = Effect.fnUntraced(function* (sessionId: SessionId) {
        return toSession(yield* found(sessionId, yield* find(sessionId)))
      })

      // Writes a changed session and the update that announces it, and reads
      // the session back. Runs in the caller's transaction.
      const save = Effect.fnUntraced(function* (
        session: Session,
        update: SessionUpdate,
        now: number
      ) {
        yield* updateRow(toRow({ ...session, updatedAt: now }))
        const envelope = yield* log.appendExisting(session.id, update, now)
        const change: SessionChange = { session: yield* load(session.id), envelopes: [envelope] }
        return change
      })

      const create = Effect.fn("SessionStore.create")(
        function* (input: NewSession) {
          // Read once, so that the project checked is the one inserted.
          const { projectId } = input
          const project = yield* findLiveProject(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          const now = yield* Clock.currentTimeMillis
          const inserted = yield* insertRow({
            id: input.id,
            projectId,
            agent: input.agent,
            title: input.title ?? null,
            checkout: input.checkout,
            state: "idle",
            closedAt: null,
            headCursor: 0,
            config: input.config,
            createdAt: now,
            updatedAt: now
            // An insert that succeeds returns its row.
          }).pipe(Effect.catchTag("NoSuchElementError", Effect.die))
          return toSession(inserted)
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.create"))
      )

      const get = Effect.fn("SessionStore.get")(
        function* (sessionId: SessionId) {
          return yield* load(sessionId)
        },
        Effect.catchTags(storeFailures("SessionStore.get"))
      )

      const list = Effect.fn("SessionStore.list")(
        function* (options?: { readonly projectId?: ProjectId | undefined }) {
          const rows =
            options?.projectId === undefined
              ? yield* findAll(undefined)
              : yield* findByProject(options.projectId)
          return (yield* readableRows("Session", SessionRow)(rows)).map(toSession)
        },
        Effect.catchTags(storeFailures("SessionStore.list"))
      )

      const setConfig = Effect.fn("SessionStore.setConfig")(
        function* (sessionId: SessionId, options: Partial<SessionConfig>) {
          const session = yield* load(sessionId)
          if (session.closedAt !== undefined) return yield* new SessionClosed({ sessionId })
          const config: SessionConfig = { ...session.config, ...options }
          if (config.model === session.config.model && config.mode === session.config.mode) {
            return unchanged(session)
          }
          const now = yield* Clock.currentTimeMillis
          return yield* save(
            { ...session, config },
            { sessionUpdate: "config_option_update", config },
            now
          )
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.setConfig"))
      )

      const setTitle = Effect.fn("SessionStore.setTitle")(
        function* (sessionId: SessionId, title: string) {
          const session = yield* load(sessionId)
          if (title === session.title) return unchanged(session)
          const now = yield* Clock.currentTimeMillis
          return yield* save(
            { ...session, title },
            { sessionUpdate: "session_info_update", title },
            now
          )
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.setTitle"))
      )

      const writeClosed = Effect.fnUntraced(function* (sessionId: SessionId) {
        const { closed } = yield* found(sessionId, yield* findStatus(sessionId))
        if (closed === 1) {
          const unchangedClose: DroppedPrompts = { droppedPrompts: [], envelopes: [] }
          return unchangedClose
        }
        const now = yield* Clock.currentTimeMillis
        const { droppedPrompts, envelopes } = yield* log.dropPrompts(sessionId, now)
        yield* updateClosed({ id: sessionId, at: now })
        const envelope = yield* log.appendExisting(
          sessionId,
          { sessionUpdate: "session_info_update", closedAt: now },
          now
        )
        const closing: DroppedPrompts = { droppedPrompts, envelopes: [...envelopes, envelope] }
        return closing
      }, committed)

      const close = Effect.fn("SessionStore.close")(
        function* (sessionId: SessionId) {
          const closing = yield* writeClosed(sessionId)
          // After the commit, so that a row that cannot be read stays closed.
          return { ...closing, session: yield* load(sessionId) }
        },
        Effect.catchTags(storeFailures("SessionStore.close"))
      )

      const isClosed = Effect.fn("SessionStore.isClosed")(
        function* (sessionId: SessionId) {
          return (yield* found(sessionId, yield* findStatus(sessionId))).closed === 1
        },
        Effect.catchTags(storeFailures("SessionStore.isClosed"))
      )

      const markWorktreeRemoved = Effect.fn("SessionStore.markWorktreeRemoved")(
        function* (sessionId: SessionId) {
          const session = yield* load(sessionId)
          if (session.closedAt === undefined) return yield* new SessionNotClosed({ sessionId })
          if (session.checkout.type === "shared" || session.checkout.removed) {
            return yield* new SessionHasNoWorktree({ sessionId })
          }
          const checkout: Checkout = { ...session.checkout, removed: true }
          const now = yield* Clock.currentTimeMillis
          return yield* save(
            { ...session, checkout },
            { sessionUpdate: "session_info_update", checkout },
            now
          )
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.markWorktreeRemoved"))
      )

      const setNativeSessionId = Effect.fn("SessionStore.setNativeSessionId")(
        function* (sessionId: SessionId, nativeSessionId: string) {
          yield* found(sessionId, yield* updateNativeSessionId({ id: sessionId, nativeSessionId }))
        },
        Effect.catchTags(storeFailures("SessionStore.setNativeSessionId"))
      )

      const resumeState = Effect.fn("SessionStore.resumeState")(
        function* (sessionId: SessionId) {
          return yield* found(sessionId, yield* findResumeState(sessionId))
        },
        Effect.catchTags(storeFailures("SessionStore.resumeState"))
      )

      const listUnfinished = findUnfinished(undefined).pipe(
        Effect.map((rows) => rows.map((row) => row.id)),
        Effect.catchTags(storeFailures("SessionStore.listUnfinished")),
        Effect.withSpan("SessionStore.listUnfinished")
      )

      const listWithUndispatched = findWithUndispatched(undefined).pipe(
        Effect.map((rows) => rows.map((row) => row.id)),
        Effect.catchTags(storeFailures("SessionStore.listWithUndispatched")),
        Effect.withSpan("SessionStore.listWithUndispatched")
      )

      const recover = Effect.fn("SessionStore.recover")(
        function* (sessionId: SessionId) {
          const { idle } = yield* found(sessionId, yield* findStatus(sessionId))
          if (idle === 1) return []
          const now = yield* Clock.currentTimeMillis
          yield* updateInterrupted({ id: sessionId, at: now })
          const cancelled = yield* log.cancelPermissions(sessionId, now)
          const ended = yield* log.appendExisting(sessionId, cutOff, now)
          return [...cancelled.map(({ envelope }) => envelope), ended]
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.recover"))
      )

      const loseMemory = Effect.fn("SessionStore.loseMemory")(
        function* (sessionId: SessionId) {
          const now = yield* Clock.currentTimeMillis
          yield* updateMemoryLost({ id: sessionId, at: now })
          return yield* log.append(sessionId, memoryLost, now)
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.loseMemory"))
      )

      const markAgentTold = Effect.fn("SessionStore.markAgentTold")(
        function* (sessionId: SessionId) {
          yield* found(sessionId, yield* updateTold(sessionId))
        },
        Effect.catchTags(storeFailures("SessionStore.markAgentTold"))
      )

      const runningAgent = Effect.fn("SessionStore.runningAgent")(
        function* (sessionId: SessionId) {
          return (yield* found(sessionId, yield* findRunningAgent(sessionId))).agent
        },
        Effect.catchTags(storeFailures("SessionStore.runningAgent"))
      )

      const setRunningAgent = Effect.fn("SessionStore.setRunningAgent")(
        function* (sessionId: SessionId, agent: AgentKind | null) {
          yield* found(sessionId, yield* updateRunningAgent({ id: sessionId, agent }))
        },
        Effect.catchTags(storeFailures("SessionStore.setRunningAgent"))
      )

      const listWithRunningAgent = findWithRunningAgent(undefined).pipe(
        Effect.map((rows) => rows.map((row) => row.id)),
        Effect.catchTags(storeFailures("SessionStore.listWithRunningAgent")),
        Effect.withSpan("SessionStore.listWithRunningAgent")
      )

      return SessionStore.of({
        create,
        get,
        list,
        setConfig,
        setTitle,
        close,
        markWorktreeRemoved,
        setNativeSessionId,
        resumeState,
        isClosed,
        listUnfinished,
        listWithUndispatched,
        recover,
        loseMemory,
        markAgentTold,
        runningAgent,
        setRunningAgent,
        listWithRunningAgent
      })
    })
  )
}
