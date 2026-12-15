import {
  AgentKind,
  Checkout,
  ProjectId,
  ProjectNotFound,
  type Session,
  SessionConfig,
  SessionHasNoWorktree,
  SessionId,
  SessionNotClosed,
  SessionNotFound,
  SessionState,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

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

const Found = Schema.Struct({ found: Schema.Literal(1) })

const found = <A>(sessionId: SessionId, row: Option.Option<A>) =>
  Effect.fromOption(row).pipe(Effect.mapError(() => new SessionNotFound({ sessionId })))

/**
 * Sessions, in the Agent Manager's database. Rows are never deleted: a
 * closed session keeps its record and its transcript.
 *
 * A session's `state` is not set here. Appending a `state_update` to the
 * `UpdateLog` sets it, in the same transaction, so the row and the
 * transcript cannot disagree.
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
    /** Every session, or one project's, oldest first. Closed ones included. */
    list(options?: {
      readonly projectId?: ProjectId | undefined
    }): Effect.Effect<ReadonlyArray<Session>, StoreError>
    /** Replaces the given config options and leaves the others alone. */
    setConfig(
      sessionId: SessionId,
      config: Partial<SessionConfig>
    ): Effect.Effect<Session, SessionNotFound | StoreError>
    setTitle(
      sessionId: SessionId,
      title: string
    ): Effect.Effect<Session, SessionNotFound | StoreError>
    /** Marks the session closed. Closing a closed session changes nothing. */
    close(sessionId: SessionId): Effect.Effect<Session, SessionNotFound | StoreError>
    /** Only a closed session with an existing worktree can lose it. */
    markWorktreeRemoved(
      sessionId: SessionId
    ): Effect.Effect<
      Session,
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
     * request, when the last process died.
     */
    readonly listUnfinished: Effect.Effect<ReadonlyArray<Session>, StoreError>
    /**
     * Records that the session was cut off mid-turn, so the agent is told on
     * its next resume, however many restarts later. Keeps the first time if
     * it is already set.
     *
     * On startup, call this for each unfinished session before appending the
     * idle `state_update` that takes it off `listUnfinished`: if the process
     * dies in between, the next start finds the session again.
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

      const insertRow = SqlSchema.void({
        Request: SessionRow,
        execute: (row) =>
          sql`
            INSERT INTO sessions
              (id, project_id, agent, title, checkout, state, closed_at, config, created_at, updated_at)
            VALUES
              (${row.id}, ${row.projectId}, ${row.agent}, ${row.title}, ${row.checkout},
               ${row.state}, ${row.closedAt}, ${row.config}, ${row.createdAt}, ${row.updatedAt})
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
        Result: SessionRow,
        execute: () => sql`SELECT ${columns} FROM sessions ORDER BY created_at, id`
      })

      const findByProject = SqlSchema.findAll({
        Request: ProjectId,
        Result: SessionRow,
        execute: (projectId) =>
          sql`
            SELECT ${columns} FROM sessions
            WHERE project_id = ${projectId}
            ORDER BY created_at, id
          `
      })

      const findUnfinished = SqlSchema.findAll({
        Request: Schema.Void,
        Result: SessionRow,
        execute: () =>
          sql`
            SELECT ${columns} FROM sessions
            WHERE closed_at IS NULL AND state <> 'idle'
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

      // Reads the session, applies `change`, and writes it back with a new
      // `updatedAt`, all in the caller's transaction. A change that returns
      // the session it was given writes nothing.
      const modify = Effect.fnUntraced(function* (
        sessionId: SessionId,
        change: (session: Session, now: number) => Session
      ) {
        const session = toSession(yield* found(sessionId, yield* find(sessionId)))
        const now = yield* Clock.currentTimeMillis
        const changed = change(session, now)
        if (changed === session) return session
        const updated: Session = { ...changed, updatedAt: now }
        yield* updateRow(toRow(updated))
        return updated
      })

      const create = Effect.fn("SessionStore.create")(
        function* (input: NewSession) {
          const project = yield* findLiveProject(input.projectId)
          if (Option.isNone(project)) {
            return yield* new ProjectNotFound({ projectId: input.projectId })
          }
          const now = yield* Clock.currentTimeMillis
          const session: Session = {
            ...input,
            state: "idle",
            headCursor: 0,
            createdAt: now,
            updatedAt: now
          }
          yield* insertRow(toRow(session))
          return session
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("SessionStore.create"))
      )

      const get = Effect.fn("SessionStore.get")(
        function* (sessionId: SessionId) {
          return toSession(yield* found(sessionId, yield* find(sessionId)))
        },
        Effect.catchTags(storeFailures("SessionStore.get"))
      )

      const list = Effect.fn("SessionStore.list")(
        function* (options?: { readonly projectId?: ProjectId | undefined }) {
          const rows =
            options?.projectId === undefined
              ? yield* findAll(undefined)
              : yield* findByProject(options.projectId)
          return rows.map(toSession)
        },
        Effect.catchTags(storeFailures("SessionStore.list"))
      )

      const setConfig = Effect.fn("SessionStore.setConfig")(
        function* (sessionId: SessionId, config: Partial<SessionConfig>) {
          return yield* modify(sessionId, (session) => ({
            ...session,
            config: { ...session.config, ...config }
          }))
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("SessionStore.setConfig"))
      )

      const setTitle = Effect.fn("SessionStore.setTitle")(
        function* (sessionId: SessionId, title: string) {
          return yield* modify(sessionId, (session) => ({ ...session, title }))
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("SessionStore.setTitle"))
      )

      const close = Effect.fn("SessionStore.close")(
        function* (sessionId: SessionId) {
          return yield* modify(sessionId, (session, now) =>
            session.closedAt === undefined ? { ...session, closedAt: now } : session
          )
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("SessionStore.close"))
      )

      const markWorktreeRemoved = Effect.fn("SessionStore.markWorktreeRemoved")(
        function* (sessionId: SessionId) {
          const session = toSession(yield* found(sessionId, yield* find(sessionId)))
          if (session.closedAt === undefined) return yield* new SessionNotClosed({ sessionId })
          if (session.checkout.type === "shared" || session.checkout.removed) {
            return yield* new SessionHasNoWorktree({ sessionId })
          }
          const updated: Session = {
            ...session,
            checkout: { ...session.checkout, removed: true },
            updatedAt: yield* Clock.currentTimeMillis
          }
          yield* updateRow(toRow(updated))
          return updated
        },
        sql.withTransaction,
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
        Effect.map((rows) => rows.map(toSession)),
        Effect.catchTags(storeFailures("SessionStore.listUnfinished")),
        Effect.withSpan("SessionStore.listUnfinished")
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
        markInterrupted,
        clearInterrupted
      })
    })
  )
}
