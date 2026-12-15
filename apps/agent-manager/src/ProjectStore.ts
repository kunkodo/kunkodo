import {
  Project,
  ProjectHasOpenSessions,
  ProjectId,
  ProjectNotFound,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

/**
 * Another live project already has this path. It carries that project, so
 * the caller can return it instead of failing. Local to the Agent Manager:
 * the protocol has no error for it.
 */
export class ProjectPathAlreadyRegistered extends Schema.TaggedError<
  ProjectPathAlreadyRegistered,
  { readonly brand: unique symbol }
>()("ProjectPathAlreadyRegistered", { project: Project }) {}

const NewProject = Schema.Struct({
  id: ProjectId,
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString
})

const Found = Schema.Struct({ found: Schema.Literal(1) })

/**
 * Registered projects (decision 0010), in the Agent Manager's database.
 *
 * Removing a project keeps its row and marks it removed, so that its closed
 * sessions, and their worktrees, still have a project to point at. A removed
 * project is not listed, is not found by `get`, and frees its path for a new
 * registration.
 */
export class ProjectStore extends Context.Service<
  ProjectStore,
  {
    /**
     * Registers a project. Paths are compared as given: the caller resolves
     * them to their canonical form first.
     */
    insert(
      project: typeof NewProject.Type
    ): Effect.Effect<Project, ProjectPathAlreadyRegistered | StoreError>
    /** A live project. */
    get(projectId: ProjectId): Effect.Effect<Project, ProjectNotFound | StoreError>
    /**
     * A project whether or not it has been removed: for a session that
     * outlived its project and still needs the repository's path.
     */
    getIncludingRemoved(projectId: ProjectId): Effect.Effect<Project, ProjectNotFound | StoreError>
    /** Live projects, oldest first. */
    readonly list: Effect.Effect<ReadonlyArray<Project>, StoreError>
    /**
     * Removes the record, never the repository. Refused while the project
     * has an open session; the check and the removal are one transaction.
     */
    remove(
      projectId: ProjectId
    ): Effect.Effect<void, ProjectNotFound | ProjectHasOpenSessions | StoreError>
  }
>()("kunkodo/agent-manager/ProjectStore") {
  static readonly layer = Layer.effect(
    ProjectStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      const columns = sql`id, name, path, created_at AS "createdAt"`

      const insertRow = SqlSchema.void({
        Request: Schema.Struct({ ...NewProject.fields, createdAt: Timestamp }),
        execute: (row) =>
          sql`
            INSERT INTO projects (id, name, path, created_at)
            VALUES (${row.id}, ${row.name}, ${row.path}, ${row.createdAt})
          `
      })

      const findLiveByPath = SqlSchema.findOneOption({
        Request: Schema.NonEmptyString,
        Result: Project,
        execute: (path) =>
          sql`SELECT ${columns} FROM projects WHERE path = ${path} AND removed_at IS NULL`
      })

      const findLive = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: Project,
        execute: (id) =>
          sql`SELECT ${columns} FROM projects WHERE id = ${id} AND removed_at IS NULL`
      })

      const find = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: Project,
        execute: (id) => sql`SELECT ${columns} FROM projects WHERE id = ${id}`
      })

      const listLive = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Project,
        execute: () =>
          sql`SELECT ${columns} FROM projects WHERE removed_at IS NULL ORDER BY created_at, id`
      })

      const findOpenSession = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: Found,
        execute: (id) =>
          sql`SELECT 1 AS found FROM sessions WHERE project_id = ${id} AND closed = 0 LIMIT 1`
      })

      const markRemoved = SqlSchema.void({
        Request: Schema.Struct({ id: ProjectId, removedAt: Timestamp }),
        execute: ({ id, removedAt }) =>
          sql`UPDATE projects SET removed_at = ${removedAt} WHERE id = ${id}`
      })

      const insert = Effect.fn("ProjectStore.insert")(
        function* (project: typeof NewProject.Type) {
          const existing = yield* findLiveByPath(project.path)
          if (Option.isSome(existing)) {
            return yield* new ProjectPathAlreadyRegistered({ project: existing.value })
          }
          const created: Project = { ...project, createdAt: yield* Clock.currentTimeMillis }
          yield* insertRow(created)
          return created
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("ProjectStore.insert"))
      )

      const get = Effect.fn("ProjectStore.get")(
        function* (projectId: ProjectId) {
          const project = yield* findLive(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          return project.value
        },
        Effect.catchTags(storeFailures("ProjectStore.get"))
      )

      const getIncludingRemoved = Effect.fn("ProjectStore.getIncludingRemoved")(
        function* (projectId: ProjectId) {
          const project = yield* find(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          return project.value
        },
        Effect.catchTags(storeFailures("ProjectStore.getIncludingRemoved"))
      )

      const list = listLive(undefined).pipe(
        Effect.catchTags(storeFailures("ProjectStore.list")),
        Effect.withSpan("ProjectStore.list")
      )

      const remove = Effect.fn("ProjectStore.remove")(
        function* (projectId: ProjectId) {
          const project = yield* findLive(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          const open = yield* findOpenSession(projectId)
          if (Option.isSome(open)) return yield* new ProjectHasOpenSessions({ projectId })
          yield* markRemoved({ id: projectId, removedAt: yield* Clock.currentTimeMillis })
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("ProjectStore.remove"))
      )

      return ProjectStore.of({ insert, get, getIncludingRemoved, list, remove })
    })
  )
}
