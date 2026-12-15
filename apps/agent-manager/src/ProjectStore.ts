import {
  AbsolutePath,
  DisplayName,
  Project,
  ProjectAlreadyRegistered,
  ProjectHasOpenSessions,
  ProjectId,
  ProjectNotFound,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ownTransaction } from "./SessionLog.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

const ProjectRow = Schema.Struct({ ...Project.fields, removedAt: Schema.NullOr(Timestamp) })

const toProject = ({ removedAt, ...row }: typeof ProjectRow.Type): Project =>
  removedAt === null ? row : { ...row, removedAt }

const NewProject = Schema.Struct({
  id: ProjectId,
  name: DisplayName,
  path: AbsolutePath
})

const Found = Schema.Struct({ found: Schema.Literal(1) })

/**
 * Registered projects (decision 0010), in the Agent Manager's database.
 *
 * Removing a project keeps its row and marks it removed, so that its closed
 * sessions, and their worktrees, still have a project to point at. A removed
 * project is hidden by default. Its path is free for a new registration.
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
    ): Effect.Effect<Project, ProjectAlreadyRegistered | StoreError>
    /** A live project. */
    get(projectId: ProjectId): Effect.Effect<Project, ProjectNotFound | StoreError>
    /**
     * A project whether or not it has been removed: for a session that
     * outlived its project and still needs the repository's path.
     */
    getIncludingRemoved(projectId: ProjectId): Effect.Effect<Project, ProjectNotFound | StoreError>
    /** Oldest first. Removed projects are included only on request. */
    list(options?: {
      readonly includeRemoved?: boolean
    }): Effect.Effect<ReadonlyArray<Project>, StoreError>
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
      const committed = ownTransaction(sql)

      const columns = sql`id, name, path, created_at AS "createdAt", removed_at AS "removedAt"`

      // Returns the row as stored, not the caller's input.
      const insertRow = SqlSchema.findOne({
        Request: Schema.Struct({ ...NewProject.fields, createdAt: Timestamp }),
        Result: ProjectRow,
        execute: (row) =>
          sql`
            INSERT INTO projects (id, name, path, created_at)
            VALUES (${row.id}, ${row.name}, ${row.path}, ${row.createdAt})
            RETURNING ${columns}
          `
      })

      const findLiveByPath = SqlSchema.findOneOption({
        Request: AbsolutePath,
        Result: ProjectRow,
        execute: (path) =>
          sql`SELECT ${columns} FROM projects WHERE path = ${path} AND removed_at IS NULL`
      })

      const findLive = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: ProjectRow,
        execute: (id) =>
          sql`SELECT ${columns} FROM projects WHERE id = ${id} AND removed_at IS NULL`
      })

      const find = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: ProjectRow,
        execute: (id) => sql`SELECT ${columns} FROM projects WHERE id = ${id}`
      })

      const listRows = SqlSchema.findAll({
        Request: Schema.Boolean,
        Result: Schema.Unknown,
        execute: (includeRemoved) =>
          sql`SELECT ${columns} FROM projects
              WHERE removed_at IS NULL OR ${includeRemoved ? 1 : 0}
              ORDER BY created_at, id`
      })

      const findOpenSession = SqlSchema.findOneOption({
        Request: ProjectId,
        Result: Found,
        execute: (id) =>
          sql`SELECT 1 AS found FROM sessions WHERE project_id = ${id} AND closed_at IS NULL LIMIT 1`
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
            return yield* new ProjectAlreadyRegistered({
              path: existing.value.path,
              projectId: existing.value.id
            })
          }
          const createdAt = yield* Clock.currentTimeMillis
          // An insert that succeeds returns its row.
          const row = yield* insertRow({ ...project, createdAt }).pipe(
            Effect.catchTag("NoSuchElementError", Effect.die)
          )
          return toProject(row)
        },
        committed,
        Effect.catchTags(storeFailures("ProjectStore.insert"))
      )

      const get = Effect.fn("ProjectStore.get")(
        function* (projectId: ProjectId) {
          const project = yield* findLive(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          return toProject(project.value)
        },
        Effect.catchTags(storeFailures("ProjectStore.get"))
      )

      const getIncludingRemoved = Effect.fn("ProjectStore.getIncludingRemoved")(
        function* (projectId: ProjectId) {
          const project = yield* find(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          return toProject(project.value)
        },
        Effect.catchTags(storeFailures("ProjectStore.getIncludingRemoved"))
      )

      const list = Effect.fn("ProjectStore.list")(
        function* (options?: { readonly includeRemoved?: boolean }) {
          const rows = yield* listRows(options?.includeRemoved ?? false)
          return (yield* readableRows("Project", ProjectRow)(rows)).map(toProject)
        },
        Effect.catchTags(storeFailures("ProjectStore.list"))
      )

      const remove = Effect.fn("ProjectStore.remove")(
        function* (projectId: ProjectId) {
          const project = yield* findLive(projectId)
          if (Option.isNone(project)) return yield* new ProjectNotFound({ projectId })
          const open = yield* findOpenSession(projectId)
          if (Option.isSome(open)) return yield* new ProjectHasOpenSessions({ projectId })
          yield* markRemoved({ id: projectId, removedAt: yield* Clock.currentTimeMillis })
        },
        committed,
        Effect.catchTags(storeFailures("ProjectStore.remove"))
      )

      return ProjectStore.of({ insert, get, getIncludingRemoved, list, remove })
    })
  )
}
