import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import type { Session } from "@kunkodo/protocol"
import { Effect, Result } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { type SessionChange, SessionStore } from "./SessionStore.ts"
import {
  errorFields,
  interleaved,
  meanwhile,
  refuse,
  seedProject,
  seedPrompt,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const start = 1_800_000_000_000

layer(TestStores, { buildPerTest: true })("SessionStore", (it) => {
  it.effect("leaves a session it cannot read out of every list", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const corrupt = yield* seedSession(project.id)
      const readable = yield* seedSession(project.id)
      yield* seedPrompt(corrupt.id, "hello")
      yield* seedPrompt(readable.id, "hello")
      yield* sql`UPDATE sessions SET state = 'running'`
      yield* sql`UPDATE sessions SET config = '{}' WHERE id = ${corrupt.id}`

      for (const list of [
        sessions.list(),
        sessions.list({ projectId: project.id }),
        sessions.listUnfinished,
        sessions.listWithUndispatched
      ]) {
        assert.deepStrictEqual(
          (yield* list).map(({ id }) => id),
          [readable.id]
        )
      }
      assert.strictEqual((yield* Effect.flip(sessions.get(corrupt.id)))._tag, "StoreError")
    })
  )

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

  it.effect("returns the session as stored, without the caller's extra fields", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const input = {
        id: yield* ids.sessionId,
        projectId: project.id,
        agent: "codex" as const,
        checkout: { type: "shared" as const, path: project.path, secret: "in the checkout" },
        config: { mode: "default", secret: "in the config" },
        nativeSessionId: "thread_123"
      }

      const session = yield* sessions.create(input)

      const expected: Session = {
        id: input.id,
        projectId: project.id,
        agent: "codex",
        checkout: { type: "shared", path: project.path },
        state: "idle",
        headCursor: 0,
        config: { mode: "default" },
        createdAt: 0,
        updatedAt: 0
      }
      assert.deepStrictEqual(session, expected)
      assert.deepStrictEqual(yield* sessions.get(session.id), expected)
    })
  )

  it.effect("does not create a session on a project removed while it was being created", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore
      const project = yield* seedProject()

      // Between the check that the project is live and the insert.
      const [created, removed] = yield* meanwhile(seedSession(project.id), {
        before: "INSERT INTO sessions",
        other: Effect.result(projects.remove(project.id))
      })

      assert.isTrue(Result.isFailure(removed))
      assert.deepStrictEqual(yield* sessions.list(), [created])
      assert.deepStrictEqual(yield* projects.get(project.id), project)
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
      const { session: closed } = yield* sessions.close(first.id)

      assert.deepStrictEqual(yield* sessions.list(), [closed, second, third])
      assert.deepStrictEqual(yield* sessions.list({ projectId: one.id }), [closed, third])
      assert.deepStrictEqual(yield* sessions.list({ projectId: two.id }), [second])
    })
  )

  it.effect("replaces only the config options it is given, and logs the whole config", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)
      yield* TestClock.adjust("5 seconds")

      const updated = yield* sessions.setConfig(session.id, { mode: "plan" })

      const config = { model: "sonnet", mode: "plan" }
      const change: SessionChange = {
        session: { ...session, config, headCursor: 1, updatedAt: start + 5000 },
        envelopes: [
          {
            cursor: 1,
            timestamp: start + 5000,
            update: { sessionUpdate: "config_option_update", config }
          }
        ]
      }
      assert.deepStrictEqual(updated, change)
      assert.deepStrictEqual(yield* sessions.get(session.id), change.session)
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), change.envelopes)

      // Nothing changed, so there is nothing to tell the clients.
      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(yield* sessions.setConfig(session.id, { mode: "plan" }), {
        session: change.session,
        envelopes: []
      })
      assert.strictEqual(yield* log.latestCursor(session.id), 1)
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
        sessions.setTitle(session.id, "Fix the build")
      ])

      const after = yield* sessions.get(session.id)
      assert.deepStrictEqual(after.config, { model: "opus", mode: "plan" })
      assert.strictEqual(after.title, "Fix the build")
      assert.strictEqual(after.headCursor, 3)
    })
  )

  it.effect("sets a title, and logs it", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)
      yield* TestClock.adjust("5 seconds")

      const updated = yield* sessions.setTitle(session.id, "Fix the build")

      const change: SessionChange = {
        session: { ...session, title: "Fix the build", headCursor: 1, updatedAt: start + 5000 },
        envelopes: [
          {
            cursor: 1,
            timestamp: start + 5000,
            update: { sessionUpdate: "session_info_update", title: "Fix the build" }
          }
        ]
      }
      assert.deepStrictEqual(updated, change)
      assert.deepStrictEqual(yield* sessions.get(session.id), change.session)
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), change.envelopes)
      assert.deepStrictEqual(yield* sessions.setTitle(session.id, "Fix the build"), {
        session: change.session,
        envelopes: []
      })
    })
  )

  it.effect("closes a session once, and logs it: closing it again changes nothing", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)
      yield* TestClock.adjust("5 seconds")

      const closed = yield* sessions.close(session.id)
      const closedAt = start + 5000
      const change: SessionChange = {
        session: { ...session, closedAt, headCursor: 1, updatedAt: closedAt },
        envelopes: [
          {
            cursor: 1,
            timestamp: closedAt,
            update: { sessionUpdate: "session_info_update", closedAt }
          }
        ]
      }
      assert.deepStrictEqual(closed, { ...change, droppedPrompts: [] })
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), change.envelopes)

      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(yield* sessions.close(session.id), {
        session: change.session,
        envelopes: [],
        droppedPrompts: []
      })
      assert.deepStrictEqual(yield* sessions.get(session.id), change.session)
      assert.strictEqual(yield* log.latestCursor(session.id), 1)
    })
  )

  it.effect("drops the prompts still waiting when it closes, and says so before closing", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const first = yield* seedPrompt(id, "first")
      const second = yield* seedPrompt(id, "second")

      const closed = yield* sessions.close(id)

      assert.deepStrictEqual(closed.droppedPrompts, [first, second])
      assert.deepStrictEqual(
        closed.envelopes.map(({ cursor, update }) => [cursor, update]),
        [
          [
            3,
            {
              sessionUpdate: "notice",
              severity: "info",
              title: "2 waiting prompts were dropped"
            }
          ],
          [4, { sessionUpdate: "session_info_update", closedAt: 0 }]
        ]
      )
      assert.strictEqual(closed.session.headCursor, 4)
      assert.deepStrictEqual(yield* log.listUndispatched(id), [])
      assert.deepStrictEqual(yield* sessions.listWithUndispatched, [])
    })
  )

  it.effect("refuses to configure a closed session", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const { session: closed } = yield* sessions.close(id)

      const error = yield* Effect.flip(sessions.setConfig(id, { mode: "plan" }))

      assert.deepStrictEqual(errorFields(error), { _tag: "SessionClosed", sessionId: id })
      assert.deepStrictEqual(yield* sessions.get(id), closed)
    })
  )

  it.effect("makes no change it cannot log", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const { id: closedId } = yield* seedSession(project.id)
      yield* seedPrompt(id, "waiting")
      yield* sessions.close(closedId)
      const before = yield* sessions.list()
      yield* refuse("INSERT ON session_updates WHEN NEW.update_json NOT LIKE '%notice%'")

      for (const attempt of [
        Effect.flip(sessions.setConfig(id, { mode: "plan" })),
        Effect.flip(sessions.setTitle(id, "Fix the build")),
        Effect.flip(sessions.close(id)),
        Effect.flip(sessions.markWorktreeRemoved(closedId))
      ]) {
        const error = yield* attempt
        assert.strictEqual(error._tag, "StoreError")
        // Neither the row, nor the notice and the drop that closing starts with.
        assert.deepStrictEqual(yield* sessions.list(), before)
        assert.strictEqual((yield* log.listUndispatched(id)).length, 1)
      }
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
      const { session: closed } = yield* sessions.close(session.id)
      yield* TestClock.adjust("5 seconds")

      const updated = yield* sessions.markWorktreeRemoved(session.id)

      const checkout = {
        type: "worktree",
        path: "/data/worktrees/one",
        branch: "kunkodo/one",
        removed: true
      } as const
      const change: SessionChange = {
        session: { ...closed, checkout, headCursor: 2, updatedAt: start + 5000 },
        envelopes: [
          {
            cursor: 2,
            timestamp: start + 5000,
            update: { sessionUpdate: "session_info_update", checkout }
          }
        ]
      }
      assert.deepStrictEqual(updated, change)
      yield* TestClock.adjust("5 seconds")
      assert.deepStrictEqual(
        errorFields(yield* Effect.flip(sessions.markWorktreeRemoved(session.id))),
        {
          _tag: "SessionHasNoWorktree",
          sessionId: session.id
        }
      )
      assert.deepStrictEqual(yield* sessions.get(session.id), change.session)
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
        ["get", Effect.asVoid(sessions.get(id))],
        ["setTitle", Effect.asVoid(sessions.setTitle(id, "Fix the build"))],
        ["markWorktreeRemoved", Effect.asVoid(sessions.markWorktreeRemoved(id))]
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

      const { session: closed } = yield* sessions.close(session.id)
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

  it.effect("finds the open sessions with prompts that were never dispatched", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      yield* seedSession(project.id)
      const { id: waiting } = yield* seedSession(project.id)
      const { id: holding } = yield* seedSession(project.id)
      const { id: dispatched } = yield* seedSession(project.id)
      const { id: dropped } = yield* seedSession(project.id)
      const { id: closed } = yield* seedSession(project.id)
      for (const id of [waiting, holding, holding, dispatched, dropped, closed]) {
        yield* seedPrompt(id, "hello")
      }
      yield* log.dispatchNext(holding)
      yield* log.dispatchNext(dispatched)
      yield* log.dropUndispatched(dropped)
      yield* sessions.close(closed)

      assert.deepStrictEqual(
        (yield* sessions.listWithUndispatched).map((session) => session.id),
        [waiting, holding]
      )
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
        Effect.flip(sessions.get(sessionId)),
        Effect.flip(sessions.setConfig(sessionId, { mode: "plan" })),
        Effect.flip(sessions.setTitle(sessionId, "Fix the build")),
        Effect.flip(sessions.close(sessionId)),
        Effect.flip(sessions.markWorktreeRemoved(sessionId)),
        Effect.flip(sessions.setNativeSessionId(sessionId, "thread_123")),
        Effect.flip(sessions.resumeState(sessionId)),
        Effect.flip(sessions.markInterrupted(sessionId)),
        Effect.flip(sessions.clearInterrupted(sessionId))
      ]
      for (const attempt of attempts) {
        const error = yield* attempt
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
      assert.strictEqual(running.headCursor, 2)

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
