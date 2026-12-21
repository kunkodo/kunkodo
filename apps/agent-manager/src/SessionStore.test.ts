import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { MessageId, type Session, SessionId, ToolCallId } from "@kunkodo/protocol"
import { Effect, Result } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { PermissionStore } from "./PermissionStore.ts"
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
} from "./test/TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const start = 1_800_000_000_000

layer(TestStores, { buildPerTest: true })("SessionStore", (it) => {
  it.effect("creates the session on the project it checked", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const projects = yield* ProjectStore
      const sessions = yield* SessionStore
      const live = yield* seedProject("/repos/live")
      const removed = yield* seedProject("/repos/removed")
      yield* projects.remove(removed.id)
      const input = {
        id: yield* ids.sessionId,
        projectId: live.id,
        agent: "claude" as const,
        checkout: { type: "shared" as const, path: live.path },
        config: { mode: "default" }
      }

      const [session] = yield* meanwhile(sessions.create(input), {
        before: "FROM projects",
        other: Effect.sync(() => Object.assign(input, { projectId: removed.id }))
      })

      assert.strictEqual(session.projectId, live.id)
    })
  )

  it.effect("leaves a session it cannot read out of a list, and still finds it to recover", () =>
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

      for (const list of [sessions.list(), sessions.list({ projectId: project.id })]) {
        assert.deepStrictEqual(
          (yield* list).map(({ id }) => id),
          [readable.id]
        )
      }
      const both = [corrupt.id, readable.id]
      assert.deepStrictEqual(yield* sessions.listUnfinished, both)
      assert.deepStrictEqual(yield* sessions.listWithUndispatched, both)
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
              title: "2 waiting prompts were dropped",
              droppedMessageIds: [first, second]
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
        interruptedAt: null,
        memoryLostAt: null
      })

      yield* sessions.setNativeSessionId(session.id, "thread_123")

      assert.deepStrictEqual(yield* sessions.resumeState(session.id), {
        nativeSessionId: "thread_123",
        interruptedAt: null,
        memoryLostAt: null
      })
      // Not a change to the public session.
      assert.deepStrictEqual(yield* sessions.get(session.id), session)
    })
  )

  it.effect("remembers which sessions may have an agent running, whatever else is in them", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const [one, closed, never] = [
        yield* seedSession(project.id),
        yield* seedSession(project.id),
        yield* seedSession(project.id)
      ]
      yield* sessions.setRunningAgent(one.id, "codex")
      yield* sessions.setRunningAgent(closed.id, "claude")
      yield* sql`UPDATE sessions SET config = '' WHERE id = ${one.id}`
      yield* sessions.close(closed.id)
      assert.deepStrictEqual(yield* sessions.listWithRunningAgent, [one.id, closed.id])
      assert.strictEqual(yield* sessions.runningAgent(one.id), "codex")
      assert.isNull(yield* sessions.runningAgent(never.id))
      yield* sessions.setRunningAgent(one.id, null)
      assert.deepStrictEqual(yield* sessions.listWithRunningAgent, [closed.id])

      const missing = SessionId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
      for (const call of [sessions.runningAgent(missing), sessions.setRunningAgent(missing, null)])
        assert.strictEqual((yield* Effect.flip(call))._tag, "SessionNotFound")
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

      assert.deepStrictEqual(yield* sessions.listUnfinished, [running.id, waiting.id])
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

      assert.deepStrictEqual(yield* sessions.listWithUndispatched, [waiting, holding])
    })
  )

  it.effect("closes a session it cannot read, which lets its project go", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const projects = yield* ProjectStore
      const log = yield* UpdateLog
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* seedPrompt(id, "hello")
      yield* sql`UPDATE sessions SET config = '' WHERE id = ${id}`
      assert.isFalse(yield* sessions.isClosed(id))

      // There is no session to return, before or after.
      assert.strictEqual((yield* Effect.flip(sessions.close(id)))._tag, "StoreError")
      assert.strictEqual((yield* Effect.flip(sessions.close(id)))._tag, "StoreError")

      assert.isTrue(yield* sessions.isClosed(id))
      const updates = (yield* log.read(id, { limit: 10 })).map(({ update }) => update.sessionUpdate)
      assert.deepStrictEqual(updates, ["user_message", "notice", "session_info_update"])
      yield* projects.remove(project.id)
    })
  )

  it.effect("recovers a session that was cut off, even one it cannot read", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const permissions = yield* PermissionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* TestClock.setTime(start)

      const cutOff = Effect.gen(function* () {
        yield* log.append(id, { sessionUpdate: "state_update", state: "running" })
        const requestId = yield* ids.permissionRequestId
        yield* permissions.record({
          id: requestId,
          sessionId: id,
          title: "Run?",
          subject: { type: "tool_call", toolCall: { toolCallId: ToolCallId.make("tool_1") } },
          options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }]
        })
        yield* log.append(id, { sessionUpdate: "state_update", state: "requires_action" })
        return requestId
      })
      const requestId = yield* cutOff
      yield* sql`UPDATE sessions SET config = '' WHERE id = ${id}`

      const envelopes = yield* sessions.recover(id)

      assert.deepStrictEqual(
        envelopes.map(({ update }) => update),
        [
          {
            sessionUpdate: "permission_resolved",
            requestId,
            outcome: { outcome: "cancelled" }
          },
          {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "error",
            error: {
              code: -32603,
              message:
                "The Agent Manager stopped during this turn. Some of its work may be lost, and the agent may not have seen the last prompt."
            }
          }
        ]
      )
      assert.deepStrictEqual(yield* log.read(id, { afterCursor: 3, limit: 10 }), envelopes)
      assert.deepStrictEqual(yield* sessions.listUnfinished, [])
      assert.strictEqual((yield* sessions.resumeState(id)).interruptedAt, start)
      // An idle session has nothing to recover.
      assert.deepStrictEqual(yield* sessions.recover(id), [])

      // A second restart before the agent was told keeps the first time.
      yield* TestClock.adjust("5 seconds")
      yield* cutOff
      yield* sessions.recover(id)
      assert.strictEqual((yield* sessions.resumeState(id)).interruptedAt, start)

      yield* sessions.markAgentTold(id)
      assert.strictEqual((yield* sessions.resumeState(id)).interruptedAt, null)
    })
  )

  it.effect("remembers that the agent lost its memory until the agent has been told", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* sessions.setNativeSessionId(id, "thread_123")
      yield* TestClock.setTime(start)

      const envelope = yield* sessions.loseMemory(id)

      assert.deepStrictEqual(yield* log.read(id, { limit: 10 }), [envelope])
      // Forgotten, so nothing tries to resume it again.
      const lost = { nativeSessionId: null, interruptedAt: null, memoryLostAt: start }
      assert.deepStrictEqual(yield* sessions.resumeState(id), lost)
      yield* sessions.setNativeSessionId(id, "thread_456")
      yield* sessions.markAgentTold(id)
      assert.deepStrictEqual(yield* sessions.resumeState(id), {
        nativeSessionId: "thread_456",
        interruptedAt: null,
        memoryLostAt: null
      })
    })
  )

  it.effect("recovers all of a session or nothing", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      yield* log.append(id, { sessionUpdate: "state_update", state: "running" })
      yield* refuse("INSERT ON session_updates")

      assert.strictEqual((yield* Effect.flip(sessions.recover(id)))._tag, "StoreError")

      assert.strictEqual((yield* sessions.resumeState(id)).interruptedAt, null)
      assert.deepStrictEqual(yield* sessions.listUnfinished, [id])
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
        Effect.flip(sessions.isClosed(sessionId)),
        Effect.flip(sessions.recover(sessionId)),
        Effect.flip(sessions.markAgentTold(sessionId)),
        Effect.flip(sessions.loseMemory(sessionId))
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

  // ── The list of sessions ──────────────────────────────────────────────────

  /** The ids of the sessions that changed after a revision, in order. */
  const changedAfter = Effect.fnUntraced(function* (afterRevision: number) {
    const sessions = yield* SessionStore
    const found = yield* sessions.listChanged({ afterRevision, limit: 100 })
    return found.sessions.map(({ session }) => session.id)
  })

  it.effect("lists every session as it is, in the order in which they last changed", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      assert.strictEqual(yield* sessions.listRevision, 0)
      assert.deepStrictEqual(yield* sessions.listChanged({ afterRevision: 0, limit: 10 }), {
        sessions: [],
        revision: 0,
        more: false
      })

      const one = yield* seedSession(project.id, { title: "One" })
      const two = yield* seedSession(project.id)
      const all = yield* sessions.listChanged({ afterRevision: 0, limit: 10 })
      assert.deepStrictEqual(all, {
        sessions: [
          { revision: 1, session: { ...one, pendingPermissions: 0, pendingQuestions: 0 } },
          { revision: 2, session: { ...two, pendingPermissions: 0, pendingQuestions: 0 } }
        ],
        revision: 2,
        more: false
      })
      assert.strictEqual(yield* sessions.listRevision, 2)
      assert.deepStrictEqual(yield* changedAfter(1), [two.id])
      assert.deepStrictEqual(yield* changedAfter(2), [])
    })
  )

  it.effect("moves a session to the end of the list with every change that a list shows", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const permissions = yield* PermissionStore
      const ids = yield* IdGenerator
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const other = yield* seedSession(project.id)
      const requestId = yield* ids.permissionRequestId
      const request = {
        id: requestId,
        sessionId: id,
        title: "Run it?",
        subject: { type: "tool_call", toolCall: { toolCallId: ToolCallId.make("call") } },
        options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }]
      } as const

      // Each is one change, and puts the session after the other one again.
      const changes: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
        ["a new state", log.append(id, { sessionUpdate: "state_update", state: "running" })],
        ["a request", permissions.record(request)],
        ["an answer", permissions.resolve(requestId, { outcome: "cancelled" })],
        ["a config", sessions.setConfig(id, { mode: "plan" })],
        ["a title", sessions.setTitle(id, "Renamed")],
        ["a turn cut off", sessions.recover(id)],
        ["closing", sessions.close(id)],
        ["its worktree gone", sessions.markWorktreeRemoved(id)]
      ]
      for (const [what, change] of changes) {
        yield* log.append(other.id, { sessionUpdate: "state_update", state: "idle" })
        const before = yield* sessions.listRevision
        yield* change
        assert.deepStrictEqual(yield* changedAfter(before), [id], what)
        assert.strictEqual(yield* sessions.listRevision, before + 1, what)
      }

      // The summary is the session as it is now, with what waits for an answer.
      yield* permissions.record({
        ...request,
        id: yield* ids.permissionRequestId,
        sessionId: other.id
      })
      const found = yield* sessions.listChanged({ afterRevision: 0, limit: 10 })
      assert.deepStrictEqual(
        found.sessions.map(({ session }) => session),
        [
          { ...(yield* sessions.get(id)), pendingPermissions: 0, pendingQuestions: 0 },
          { ...(yield* sessions.get(other.id)), pendingPermissions: 1, pendingQuestions: 0 }
        ]
      )
    })
  )

  it.effect("gives every change a revision of its own, however many come at once", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const made = yield* interleaved(Array.from({ length: 12 }, () => seedSession(project.id)))
      yield* interleaved(
        made.flatMap(({ id }, index) => [
          Effect.asVoid(sessions.setTitle(id, `Session ${index}`)),
          Effect.asVoid(log.append(id, { sessionUpdate: "state_update", state: "running" }))
        ])
      )

      const found = yield* sessions.listChanged({ afterRevision: 0, limit: 100 })
      const revisions = found.sessions.map(({ revision }) => revision)
      assert.strictEqual(new Set(revisions).size, made.length)
      // Twelve sessions and two changes to each: none was given out twice.
      assert.strictEqual(yield* sessions.listRevision, made.length * 3)
      assert.isTrue(revisions.every((revision) => revision > made.length))
      assert.deepStrictEqual(
        revisions,
        revisions.toSorted((a, b) => a - b)
      )
    })
  )

  it.effect("leaves the list as it is for what a list does not show, and for a failed change", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const before = yield* sessions.listRevision

      yield* log.append(id, {
        sessionUpdate: "agent_message_chunk",
        messageId: MessageId.make("msg"),
        content: { type: "text", text: "output" }
      })
      yield* log.append(id, { sessionUpdate: "notice", severity: "info", title: "Something" })
      yield* seedPrompt(id, "hello")
      yield* sessions.setNativeSessionId(id, "thread")
      // The same title again is no change.
      yield* sessions.setTitle(id, "Name")
      const named = yield* sessions.listRevision
      yield* sessions.setTitle(id, "Name")
      assert.strictEqual(named, before + 1)
      assert.strictEqual(yield* sessions.listRevision, named)

      // Rolled back with the rest of its transaction.
      yield* refuse("INSERT ON session_updates")
      yield* Effect.flip(sessions.setTitle(id, "Another"))
      assert.strictEqual(yield* sessions.listRevision, named)
      // Only the head moved, which a summary has as it is when it is read.
      const [listed] = (yield* sessions.listChanged({ afterRevision: 0, limit: 10 })).sessions
      assert.strictEqual(listed?.session.headCursor, 4)
    })
  )

  it.effect("reads the list in pages, and passes over a session that it cannot read", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const sql = yield* SqlClient.SqlClient
      const project = yield* seedProject()
      const made = yield* Effect.forEach(Array.from({ length: 5 }), () => seedSession(project.id))
      const ids = made.map(({ id }) => id)
      yield* sql`UPDATE sessions SET config = '{}' WHERE id IN ${sql.in([ids[1], ids[4]])}`

      const page = (afterRevision: number) => sessions.listChanged({ afterRevision, limit: 2 })
      const first = yield* page(0)
      assert.deepStrictEqual(
        [first.sessions.map(({ session }) => session.id), first.revision, first.more],
        [[ids[0]], 2, true]
      )
      const second = yield* page(first.revision)
      assert.deepStrictEqual(
        [second.sessions.map(({ session }) => session.id), second.revision, second.more],
        [[ids[2], ids[3]], 4, true]
      )
      // Nothing to show of the last one, and still past it.
      assert.deepStrictEqual(yield* page(second.revision), {
        sessions: [],
        revision: 5,
        more: false
      })
      assert.deepStrictEqual(yield* page(5), { sessions: [], revision: 5, more: false })

      yield* sql`ALTER TABLE store_identity RENAME TO gone`
      assert.strictEqual((yield* Effect.flip(sessions.storeId))._tag, "StoreError")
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
        assert.deepStrictEqual(yield* sessions.listUnfinished, [running.id])

        yield* sessions.recover(running.id)
        assert.deepStrictEqual(yield* sessions.resumeState(running.id), {
          nativeSessionId: "thread_123",
          interruptedAt: start + 60_000,
          memoryLostAt: null
        })
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )

  it.effect("keeps its id and its revisions when it is opened again, and shares neither", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const state = Effect.gen(function* () {
        const sessions = yield* SessionStore
        return [yield* sessions.storeId, yield* sessions.listRevision] as const
      })
      const first = yield* Effect.gen(function* () {
        const project = yield* seedProject()
        yield* seedSession(project.id)
        yield* seedSession(project.id)
        return yield* state
      }).pipe(Effect.provide(storesAt(dataDir)))
      assert.strictEqual(first[1], 2)
      assert.deepStrictEqual(yield* state.pipe(Effect.provide(storesAt(dataDir))), first)

      // Another data directory counts from the start, under another id.
      const [otherId, revision] = yield* state.pipe(Effect.provide(storesAt(yield* tempDataDir)))
      assert.notStrictEqual(otherId, first[0])
      assert.strictEqual(revision, 0)
    })
  )
})
