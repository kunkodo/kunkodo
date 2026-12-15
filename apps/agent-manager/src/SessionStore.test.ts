import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import type { Session } from "@kunkodo/protocol"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionStore } from "./SessionStore.ts"
import {
  errorFields,
  interleaved,
  seedProject,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const start = 1_800_000_000_000

layer(TestStores, { buildPerTest: true })("SessionStore", (it) => {
  it.effect("creates an idle, open session, stamped with the clock's time", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      yield* TestClock.setTime(start)

      const id = yield* ids.sessionId
      const session = yield* sessions.create({
        id,
        projectId: project.id,
        agent: "codex",
        title: "Fix the build",
        checkout: { type: "shared", path: project.path },
        config: { model: "gpt-6.3-astra", mode: "default" }
      })

      const expected: Session = {
        id,
        projectId: project.id,
        agent: "codex",
        title: "Fix the build",
        checkout: { type: "shared", path: project.path },
        state: "idle",
        headCursor: 0,
        config: { model: "gpt-6.3-astra", mode: "default" },
        createdAt: start,
        updatedAt: start
      }
      assert.deepStrictEqual(session, expected)
      // The public session is all `get` returns: no driver id, no restart flag.
      assert.deepStrictEqual(yield* sessions.get(id), expected)
    })
  )

  it.effect("keeps the model absent until initialization", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id, { config: { mode: "default" } })
      assert.deepStrictEqual((yield* sessions.get(session.id)).config, { mode: "default" })
      yield* sessions.setConfig(session.id, { model: "opus" })
      assert.deepStrictEqual((yield* sessions.get(session.id)).config, {
        mode: "default",
        model: "opus"
      })
    })
  )

  it.effect("leaves the title out when a session has none", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      assert.isFalse("title" in session)
      assert.isFalse("title" in (yield* sessions.get(session.id)))
    })
  )

  it.effect("refuses a session on a project that is missing or removed", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore
      const removed = yield* seedProject()
      yield* projects.remove(removed.id)

      for (const projectId of [yield* ids.projectId, removed.id]) {
        const error = yield* Effect.flip(seedSession(projectId))
        assert.deepStrictEqual(errorFields(error), { _tag: "ProjectNotFound", projectId })
      }
      assert.deepStrictEqual(yield* sessions.list(), [])
    })
  )

  it.effect("lists every session, or one project's, oldest first and closed ones included", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const one = yield* seedProject("/repos/one")
      const two = yield* seedProject("/repos/two")
      const first = yield* seedSession(one.id)
      yield* TestClock.adjust("1 second")
      const second = yield* seedSession(two.id)
      yield* TestClock.adjust("1 second")
      const third = yield* seedSession(one.id)
      const closed = yield* sessions.close(first.id)

      assert.deepStrictEqual(yield* sessions.list(), [closed, second, third])
      assert.deepStrictEqual(yield* sessions.list({ projectId: one.id }), [closed, third])
      assert.deepStrictEqual(yield* sessions.list({ projectId: two.id }), [second])
    })
  )

  it.effect("replaces only the config options it is given", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)
      yield* TestClock.adjust("5 seconds")

      const updated = yield* sessions.setConfig(session.id, { mode: "plan" })

      assert.deepStrictEqual(updated, {
        ...session,
        config: { model: "sonnet", mode: "plan" },
        updatedAt: start + 5000
      })
      assert.deepStrictEqual(yield* sessions.get(session.id), updated)
    })
  )

  it.effect("keeps every change when several arrive at once", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      yield* interleaved([
        sessions.setConfig(session.id, { model: "opus" }),
        sessions.setConfig(session.id, { mode: "plan" }),
        sessions.setTitle(session.id, "Fix the build"),
        sessions.close(session.id)
      ])

      const after = yield* sessions.get(session.id)
      assert.deepStrictEqual(after.config, { model: "opus", mode: "plan" })
      assert.strictEqual(after.title, "Fix the build")
      assert.strictEqual(after.closedAt, 0)
    })
  )

  it.effect("sets a title", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)
      yield* TestClock.adjust("5 seconds")

      const updated = yield* sessions.setTitle(session.id, "Fix the build")

      assert.deepStrictEqual(updated, {
        ...session,
        title: "Fix the build",
        updatedAt: start + 5000
      })
      assert.deepStrictEqual(yield* sessions.get(session.id), updated)
    })
  )

  it.effect("closes a session once: closing it again changes nothing", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)
      yield* TestClock.adjust("5 seconds")

      const closed = yield* sessions.close(session.id)
      assert.deepStrictEqual(closed, {
        ...session,
        closedAt: start + 5000,
        updatedAt: start + 5000
      })

      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(yield* sessions.close(session.id), closed)
      assert.deepStrictEqual(yield* sessions.get(session.id), closed)
    })
  )

  it.effect("marks a worktree removed, keeping its path and branch", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id, {
        checkout: {
          type: "worktree",
          path: "/data/worktrees/one",
          branch: "kunkodo/one",
          removed: false
        }
      })
      assert.deepStrictEqual(
        errorFields(yield* Effect.flip(sessions.markWorktreeRemoved(session.id))),
        {
          _tag: "SessionNotClosed",
          sessionId: session.id
        }
      )
      assert.deepStrictEqual(yield* sessions.get(session.id), session)
      const closed = yield* sessions.close(session.id)
      yield* TestClock.adjust("5 seconds")

      const updated = yield* sessions.markWorktreeRemoved(session.id)

      assert.deepStrictEqual(updated, {
        ...closed,
        checkout: {
          type: "worktree",
          path: "/data/worktrees/one",
          branch: "kunkodo/one",
          removed: true
        },
        updatedAt: start + 5000
      })
      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(
        errorFields(yield* Effect.flip(sessions.markWorktreeRemoved(session.id))),
        {
          _tag: "SessionHasNoWorktree",
          sessionId: session.id
        }
      )
      assert.deepStrictEqual(yield* sessions.get(session.id), updated)
    })
  )

  it.effect("names the operation that failed when a stored session cannot be read", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* sql`UPDATE sessions SET checkout = '{}' WHERE id = ${id}`

      for (const [name, attempt] of [
        ["get", sessions.get(id)],
        ["setTitle", sessions.setTitle(id, "Fix the build")],
        ["markWorktreeRemoved", sessions.markWorktreeRemoved(id)]
      ] as const) {
        const error = yield* Effect.flip(attempt)
        assert.strictEqual(error._tag, "StoreError")
        assert.strictEqual(error.message, `SessionStore.${name}: a value did not match its schema`)
      }
    })
  )

  it.effect("leaves a session on the shared checkout unchanged: it has no worktree", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id, {
        checkout: { type: "shared", path: project.path }
      })
      yield* TestClock.adjust("5 seconds")

      const closed = yield* sessions.close(session.id)
      assert.deepStrictEqual(
        errorFields(yield* Effect.flip(sessions.markWorktreeRemoved(session.id))),
        {
          _tag: "SessionHasNoWorktree",
          sessionId: session.id
        }
      )
      assert.deepStrictEqual(yield* sessions.get(session.id), closed)
    })
  )

  it.effect("keeps the driver's own session id beside the session, not in it", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      assert.deepStrictEqual(yield* sessions.resumeState(session.id), {
        nativeSessionId: null,
        interruptedAt: null
      })

      yield* sessions.setNativeSessionId(session.id, "thread_123")

      assert.deepStrictEqual(yield* sessions.resumeState(session.id), {
        nativeSessionId: "thread_123",
        interruptedAt: null
      })
      // Not a change to the public session.
      assert.deepStrictEqual(yield* sessions.get(session.id), session)
    })
  )

  it.effect("finds the open sessions a restart caught mid-turn", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const idle = yield* seedSession(project.id)
      const running = yield* seedSession(project.id)
      const waiting = yield* seedSession(project.id)
      const finished = yield* seedSession(project.id)
      const closed = yield* seedSession(project.id)
      assert.deepStrictEqual(yield* sessions.listUnfinished, [])

      yield* log.append(running.id, { sessionUpdate: "state_update", state: "running" })
      yield* log.append(waiting.id, { sessionUpdate: "state_update", state: "requires_action" })
      yield* log.append(finished.id, { sessionUpdate: "state_update", state: "running" })
      yield* log.append(finished.id, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn"
      })
      yield* log.append(closed.id, { sessionUpdate: "state_update", state: "running" })
      yield* sessions.close(closed.id)

      const unfinished = yield* sessions.listUnfinished
      assert.deepStrictEqual(
        unfinished.map((session) => [session.id, session.state]),
        [
          [running.id, "running"],
          [waiting.id, "requires_action"]
        ]
      )
      assert.strictEqual((yield* sessions.get(idle.id)).state, "idle")
    })
  )

  it.effect("remembers that a session was interrupted until it is cleared", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      yield* TestClock.setTime(start)

      yield* sessions.markInterrupted(session.id)
      yield* TestClock.adjust("5 seconds")
      // A second restart before the agent was told keeps the first time.
      yield* sessions.markInterrupted(session.id)
      assert.strictEqual((yield* sessions.resumeState(session.id)).interruptedAt, start)
      // Not a change to the public session.
      assert.deepStrictEqual(yield* sessions.get(session.id), session)

      yield* sessions.clearInterrupted(session.id)
      assert.strictEqual((yield* sessions.resumeState(session.id)).interruptedAt, null)

      yield* sessions.markInterrupted(session.id)
      assert.strictEqual((yield* sessions.resumeState(session.id)).interruptedAt, start + 5000)
    })
  )

  it.effect("fails with SessionNotFound for a session that does not exist", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessions = yield* SessionStore
      const sessionId = yield* ids.sessionId

      const attempts = [
        sessions.get(sessionId),
        sessions.setConfig(sessionId, { mode: "plan" }),
        sessions.setTitle(sessionId, "Fix the build"),
        sessions.close(sessionId),
        sessions.markWorktreeRemoved(sessionId),
        sessions.setNativeSessionId(sessionId, "thread_123"),
        sessions.resumeState(sessionId),
        sessions.markInterrupted(sessionId),
        sessions.clearInterrupted(sessionId)
      ]
      for (const attempt of attempts) {
        const error = yield* Effect.flip(attempt)
        assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId })
      }
    })
  )

  it.effect("turns a database failure into a StoreError, not a defect", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      // The same id again breaks the primary key.
      const error = yield* Effect.flip(
        sessions.create({
          id: session.id,
          projectId: project.id,
          agent: "claude",
          checkout: { type: "shared", path: project.path },
          config: { model: "sonnet", mode: "default" }
        })
      )

      assert.strictEqual(error._tag, "StoreError")
      assert.strictEqual(error.message, "SessionStore.create: database error (ConstraintError)")
      assert.deepStrictEqual(yield* sessions.list(), [session])
    })
  )

  it.effect("turns a value its schema rejects into a StoreError, and writes nothing", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      const error = yield* Effect.flip(sessions.setTitle(session.id, ""))

      assert.strictEqual(error._tag, "StoreError")
      assert.strictEqual(error.message, "SessionStore.setTitle: a value did not match its schema")
      assert.deepStrictEqual(yield* sessions.get(session.id), session)
    })
  )
})

layer(NodeServices.layer)("SessionStore on disk", (it) => {
  it.effect("keeps sessions, with what a resume needs, across closing and reopening", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      yield* TestClock.setTime(start)

      const [running, closed] = yield* Effect.gen(function* () {
        const sessions = yield* SessionStore
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const first = yield* seedSession(project.id, { title: "Fix the build" })
        const second = yield* seedSession(project.id)
        yield* sessions.setNativeSessionId(first.id, "thread_123")
        yield* sessions.setConfig(first.id, { model: "opus" })
        yield* log.append(first.id, { sessionUpdate: "state_update", state: "running" })
        yield* sessions.close(second.id)
        yield* sessions.markWorktreeRemoved(second.id)
        return [yield* sessions.get(first.id), yield* sessions.get(second.id)] as const
      }).pipe(Effect.provide(storesAt(dataDir)))

      assert.strictEqual(running.state, "running")
      assert.strictEqual(running.config.model, "opus")
      assert.strictEqual(closed.closedAt, start)
      assert.strictEqual(running.headCursor, 1)

      // The process died mid-turn. A new one opens the same database.
      yield* TestClock.adjust("1 minute")
      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore
        assert.deepStrictEqual(yield* sessions.list(), [running, closed])
        assert.deepStrictEqual(yield* sessions.listUnfinished, [running])

        yield* sessions.markInterrupted(running.id)
        assert.deepStrictEqual(yield* sessions.resumeState(running.id), {
          nativeSessionId: "thread_123",
          interruptedAt: start + 60_000
        })
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )
})
