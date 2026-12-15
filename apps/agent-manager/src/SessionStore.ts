import {
  AgentKind,
  Checkout,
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
import { type DroppedPrompts, makeSessionLog, ownTransaction } from "./SessionLog.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

/** What `create` takes. A session starts idle and open. */
export const NewSession = Schema.Struct({
  id: SessionId,
  projectId: ProjectId,
  agent: AgentKind,
  title: Schema.optionalKey(Schema.NonEmptyString),
  checkout: Checkout,
  config: SessionConfig
})
export type NewSession = typeof NewSession.Type

/**
 * What a driver needs to pick a session up again. Neither field is part of
 * the public `Session`, and neither leaves the Agent Manager.
 */
export const SessionResumeState = Schema.Struct({
  /**
   * The driver's own id for the session (the Agent SDK's `session_id`,
   * Codex's `threadId`, decision 0007). Null until the driver reports one.
   */
  nativeSessionId: Schema.NullOr(Schema.NonEmptyString),
  /**
   * When a restart found the session mid-turn. Null once the agent has been
   * told that it was restarted and may have lost work.
   */
  interruptedAt: Schema.NullOr(Timestamp)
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
  title: Schema.NullOr(Schema.NonEmptyString),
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
     * This and the lists below leave out a row that cannot be read.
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
     * Call it last, once the turn has ended, pending permission requests are
     * cancelled and the agent process is gone. Nothing here does those.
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
     * Open sessions that are not idle. When the Agent Manager starts, these
     * are the sessions that were running a turn, or waiting on a permission
     * request, when the last process died. That includes a turn whose prompt
     * was dispatched and may never have reached the agent.
     *
     * To recover each one: `markInterrupted`, then cancel its pending
     * permission requests, then append the idle `state_update`. That last step
     * takes it off this list, so if the process dies in between, the next
     * start finds it again.
     */
    readonly listUnfinished: Effect.Effect<ReadonlyArray<Session>, StoreError>
    /**
     * Open sessions with accepted prompts that were never handed to the agent.
     * On startup, once the unfinished sessions are recovered, call
     * `UpdateLog.dispatchNext` for each, so a restart loses no accepted prompt.
     */
    readonly listWithUndispatched: Effect.Effect<ReadonlyArray<Session>, StoreError>
    /**
     * Records that the session was cut off mid-turn, so the agent is told on
     * its next resume, however many restarts later. Keeps the first time if
     * it is already set.
     */
    markInterrupted(sessionId: SessionId): Effect.Effect<void, SessionNotFound | StoreError>
    /** Call once the agent has been told. */
    clearInterrupted(sessionId: SessionId): Effect.Effect<void, SessionNotFound | StoreError>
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
        Result: Schema.Unknown,
        execute: () =>
          sql`
            SELECT ${columns} FROM sessions
            WHERE closed_at IS NULL AND state <> 'idle'
            ORDER BY created_at, id
          `
      })

      const findWithUndispatched = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Unknown,
        execute: () =>
          sql`
            SELECT ${columns} FROM sessions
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
            SELECT native_session_id AS "nativeSessionId", interrupted_at AS "interruptedAt"
            FROM sessions WHERE id = ${id}
          `
      })

      // Each of these returns the row's id, so a missing session shows as no
      // row and not as a silent no-op.
      const Updated = Schema.Struct({ id: SessionId })

      const updateNativeSessionId = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: SessionId, nativeSessionId: Schema.NonEmptyString }),
        Result: Updated,
        execute: ({ id, nativeSessionId }) =>
          sql`
            UPDATE sessions SET native_session_id = ${nativeSessionId}
            WHERE id = ${id} RETURNING id
          `
      })

      const updateInterrupted = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: SessionId, at: Timestamp }),
        Result: Updated,
        execute: ({ id, at }) =>
          sql`
            UPDATE sessions SET interrupted_at = COALESCE(interrupted_at, ${at})
            WHERE id = ${id} RETURNING id
          `
      })

      const updateNotInterrupted = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Updated,
        execute: (id) =>
          sql`UPDATE sessions SET interrupted_at = NULL WHERE id = ${id} RETURNING id`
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
          const project = yield* findLiveProject(input.projectId)
          if (Option.isNone(project)) {
            return yield* new ProjectNotFound({ projectId: input.projectId })
          }
          const now = yield* Clock.currentTimeMillis
          const inserted = yield* insertRow({
            id: input.id,
            projectId: input.projectId,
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

      const close = Effect.fn("SessionStore.close")(
        function* (sessionId: SessionId) {
          const session = yield* load(sessionId)
          if (session.closedAt !== undefined) return { ...unchanged(session), droppedPrompts: [] }
          const now = yield* Clock.currentTimeMillis
          const { droppedPrompts, envelopes } = yield* log.dropPrompts(sessionId, now)
          const closed = yield* save(
            { ...session, closedAt: now },
            { sessionUpdate: "session_info_update", closedAt: now },
            now
          )
          return {
            session: closed.session,
            envelopes: [...envelopes, ...closed.envelopes],
            droppedPrompts
          }
        },
        committed,
        Effect.catchTags(storeFailures("SessionStore.close"))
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
        Effect.flatMap(readableRows("Session", SessionRow)),
        Effect.map((rows) => rows.map(toSession)),
        Effect.catchTags(storeFailures("SessionStore.listUnfinished")),
        Effect.withSpan("SessionStore.listUnfinished")
      )

      const listWithUndispatched = findWithUndispatched(undefined).pipe(
        Effect.flatMap(readableRows("Session", SessionRow)),
        Effect.map((rows) => rows.map(toSession)),
        Effect.catchTags(storeFailures("SessionStore.listWithUndispatched")),
        Effect.withSpan("SessionStore.listWithUndispatched")
      )

      const markInterrupted = Effect.fn("SessionStore.markInterrupted")(
        function* (sessionId: SessionId) {
          const at = yield* Clock.currentTimeMillis
          yield* found(sessionId, yield* updateInterrupted({ id: sessionId, at }))
        },
        Effect.catchTags(storeFailures("SessionStore.markInterrupted"))
      )

      const clearInterrupted = Effect.fn("SessionStore.clearInterrupted")(
        function* (sessionId: SessionId) {
          yield* found(sessionId, yield* updateNotInterrupted(sessionId))
        },
        Effect.catchTags(storeFailures("SessionStore.clearInterrupted"))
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
        listUnfinished,
        listWithUndispatched,
        markInterrupted,
        clearInterrupted
      })
    })
  )
}
