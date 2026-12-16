import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { Array as Arr, Cause, Effect, Logger, Result } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionStore } from "./SessionStore.ts"
import {
  errorFields,
  interleaved,
  meanwhile,
  seedProject,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./test/TestStores.ts"

layer(TestStores, { buildPerTest: true })("ProjectStore", (it) => {
  it.effect("leaves a project it cannot read out of the list, and logs only its id", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const sql = yield* SqlClient.SqlClient
      const corrupt = yield* seedProject("/repos/SECRET")
      const readable = yield* seedProject("/repos/readable")
      yield* sql`UPDATE projects SET name = '' WHERE id = ${corrupt.id}`
      const logged: Array<string> = []
      const logger = Logger.make((entry) => {
        logged.push(`${String(entry.message)} ${Cause.pretty(entry.cause)}`)
      })

      const listed = yield* projects.list().pipe(Effect.provide(Logger.layer([logger])))

      assert.deepStrictEqual(listed, [readable])
      assert.strictEqual(logged.length, 1)
      assert.include(logged[0], corrupt.id)
      assert.notInclude(logged[0], "SECRET")
    })
  )

  it.effect("inserts a project, stamped with the clock's time, and gets it back", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore
      yield* TestClock.setTime(1_800_000_000_000)

      const id = yield* ids.projectId
      const project = yield* projects.insert({ id, name: "kunkodo", path: "/repos/kunkodo" })

      assert.deepStrictEqual(project, {
        id,
        name: "kunkodo",
        path: "/repos/kunkodo",
        createdAt: 1_800_000_000_000
      })
      assert.deepStrictEqual(yield* projects.get(id), project)
    })
  )

  it.effect("lists projects oldest first", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      assert.deepStrictEqual(yield* projects.list(), [])

      const first = yield* seedProject("/repos/first")
      yield* TestClock.adjust("1 second")
      const second = yield* seedProject("/repos/second")

      assert.deepStrictEqual(yield* projects.list(), [first, second])
    })
  )

  it.effect("fails with ProjectNotFound for a project that was never registered", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore
      const projectId = yield* ids.projectId

      for (const lookup of [projects.get, projects.getIncludingRemoved, projects.remove]) {
        const error = yield* Effect.flip(lookup(projectId))
        assert.strictEqual(error._tag, "ProjectNotFound")
        assert.deepStrictEqual(errorFields(error), { _tag: "ProjectNotFound", projectId })
      }
    })
  )

  it.effect("refuses a path that a live project already has, and says which project", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore
      const existing = yield* seedProject("/repos/kunkodo")

      const error = yield* Effect.flip(
        projects.insert({ id: yield* ids.projectId, name: "again", path: "/repos/kunkodo" })
      )

      assert.strictEqual(error._tag, "ProjectAlreadyRegistered")
      if (error._tag !== "ProjectAlreadyRegistered") return
      assert.strictEqual(error.projectId, existing.id)
      assert.strictEqual(error.path, existing.path)
      assert.deepStrictEqual(yield* projects.list(), [existing])
    })
  )

  it.effect("registers a path once when many registrations arrive at once", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore

      const results = yield* interleaved(
        Arr.range(1, 10).map((n) =>
          Effect.gen(function* () {
            return yield* projects.insert({
              id: yield* ids.projectId,
              name: `project ${n}`,
              path: "/repos/kunkodo"
            })
          }).pipe(Effect.result)
        )
      )

      const registered = yield* projects.list()
      assert.strictEqual(registered.length, 1)
      assert.strictEqual(results.filter(Result.isSuccess).length, 1)
      // Every other registration is told which project has the path.
      for (const result of results) {
        if (Result.isSuccess(result)) continue
        assert.strictEqual(result.failure._tag, "ProjectAlreadyRegistered")
        if (result.failure._tag !== "ProjectAlreadyRegistered") continue
        assert.strictEqual(result.failure.projectId, registered[0]?.id)
        assert.strictEqual(result.failure.path, registered[0]?.path)
      }
    })
  )

  it.effect("hides removed projects by default and frees their paths", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const kept = yield* seedProject("/repos/kept")
      const removed = yield* seedProject("/repos/removed")

      yield* TestClock.setTime(123)
      yield* projects.remove(removed.id)
      const tombstone = { ...removed, removedAt: 123 }
      assert.deepStrictEqual(yield* projects.list({ includeRemoved: true }), [kept, tombstone])
      assert.deepStrictEqual(yield* projects.list({ includeRemoved: false }), [kept])

      assert.deepStrictEqual(yield* projects.list(), [kept])
      assert.strictEqual((yield* Effect.flip(projects.get(removed.id)))._tag, "ProjectNotFound")
      assert.strictEqual((yield* Effect.flip(projects.remove(removed.id)))._tag, "ProjectNotFound")
      // Still there for a closed session that needs the repository's path.
      assert.deepStrictEqual(yield* projects.getIncludingRemoved(removed.id), tombstone)

      const again = yield* seedProject("/repos/removed")
      assert.notStrictEqual(again.id, removed.id)
      assert.deepStrictEqual(yield* projects.list(), [kept, again])
    })
  )

  it.effect("refuses to remove a project while it has an open session", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const closed = yield* seedSession(project.id)
      const open = yield* seedSession(project.id)
      yield* sessions.close(closed.id)

      const error = yield* Effect.flip(projects.remove(project.id))
      assert.strictEqual(error._tag, "ProjectHasOpenSessions")
      assert.deepStrictEqual(errorFields(error), {
        _tag: "ProjectHasOpenSessions",
        projectId: project.id
      })
      assert.deepStrictEqual(yield* projects.get(project.id), project)

      // Once its last open session is closed, it can go. Its sessions stay.
      yield* sessions.close(open.id)
      yield* projects.remove(project.id)
      assert.deepStrictEqual(yield* projects.list(), [])
      assert.strictEqual((yield* sessions.list({ projectId: project.id })).length, 2)
      assert.strictEqual((yield* sessions.get(open.id)).projectId, project.id)
    })
  )

  it.effect("never both removes a project and opens a session on it", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore

      // Whichever of the two gets there first, the other is refused.
      for (const n of Arr.range(1, 10)) {
        const project = yield* seedProject(`/repos/${n}`)
        const [removed, created] = yield* interleaved([
          projects.remove(project.id).pipe(
            Effect.as("removed"),
            Effect.catchTag("ProjectHasOpenSessions", () => Effect.succeed("refused"))
          ),
          seedSession(project.id).pipe(
            Effect.as("created"),
            Effect.catchTag("ProjectNotFound", () => Effect.succeed("refused"))
          )
        ])

        assert.deepStrictEqual(
          [removed, created].toSorted(),
          removed === "removed" ? ["refused", "removed"] : ["created", "refused"]
        )
        const open = (yield* sessions.list({ projectId: project.id })).length
        const live = (yield* projects.list()).some((listed) => listed.id === project.id)
        assert.deepStrictEqual([open, live], removed === "removed" ? [0, false] : [1, true])
      }
    })
  )

  it.effect("does not remove a project that gained a session while it was being removed", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore
      const project = yield* seedProject()

      // Between the check that no session is open and the removal.
      const [, created] = yield* meanwhile(projects.remove(project.id), {
        before: "UPDATE projects",
        other: Effect.result(seedSession(project.id))
      })

      assert.isTrue(Result.isFailure(created))
      if (Result.isFailure(created)) {
        assert.strictEqual(created.failure._tag, "ProjectNotFound")
      }
      assert.deepStrictEqual(yield* sessions.list(), [])
      assert.deepStrictEqual(yield* projects.list(), [])
    })
  )

  it.effect("returns the project as stored, without the caller's extra fields", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore
      const input = { id: yield* ids.projectId, name: "kunkodo", path: "/repo", secret: "extra" }

      const project = yield* projects.insert(input)

      assert.deepStrictEqual(project, {
        id: input.id,
        name: "kunkodo",
        path: "/repo",
        createdAt: 0
      })
    })
  )

  it.effect("turns a database failure into a StoreError, not a defect", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const project = yield* seedProject("/repos/one")

      // The same id on another path breaks the primary key.
      const error = yield* Effect.flip(
        projects.insert({ id: project.id, name: "two", path: "/repos/two" })
      )

      assert.strictEqual(error._tag, "StoreError")
      assert.strictEqual(error.message, "ProjectStore.insert: database error (ConstraintError)")
      assert.deepStrictEqual(yield* projects.list(), [project])
    })
  )

  it.effect("turns a value its schema rejects into a StoreError", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore

      const error = yield* Effect.flip(
        projects.insert({ id: yield* ids.projectId, name: "", path: "/repos/kunkodo" })
      )

      assert.strictEqual(error._tag, "StoreError")
      assert.strictEqual(error.message, "ProjectStore.insert: a value did not match its schema")
      assert.deepStrictEqual(yield* projects.list(), [])
    })
  )
})

layer(NodeServices.layer)("ProjectStore on disk", (it) => {
  it.effect("keeps projects, and which were removed, across closing and reopening", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir

      const [kept, removed] = yield* Effect.gen(function* () {
        const projects = yield* ProjectStore
        const first = yield* seedProject("/repos/kept")
        const second = yield* seedProject("/repos/removed")
        yield* TestClock.setTime(100)
        yield* projects.remove(second.id)
        return [first, { ...second, removedAt: 100 }] as const
      }).pipe(Effect.provide(storesAt(dataDir)))

      yield* Effect.gen(function* () {
        const projects = yield* ProjectStore
        assert.deepStrictEqual(yield* projects.list(), [kept])
        assert.deepStrictEqual(yield* projects.get(kept.id), kept)
        assert.strictEqual((yield* Effect.flip(projects.get(removed.id)))._tag, "ProjectNotFound")
        assert.deepStrictEqual(yield* projects.getIncludingRemoved(removed.id), removed)
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )
})
