import { testForgeWrites } from "./test/TestForgeWrites.ts"
import { WorkflowManager } from "./WorkflowManager.ts"
import { assert, layer } from "@effect/vitest"
import {
  InvalidConfigOption,
  NotGitRepository,
  PermissionRequestId,
  ProjectId,
  type SessionId,
  SessionId as SessionIdSchema,
  WorkstreamId,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import { Cause, Effect, Exit, Fiber, Layer, Stream } from "effect"
import { RpcTest } from "effect/rpc"
import { SqlClient } from "effect/sql"
import packageJson from "../package.json" with { type: "json" }
import { FakeCheckouts } from "./test/FakeCheckouts.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { Git } from "./Git.ts"
import { Repositories } from "./Repositories.ts"
import { maxPageSize, RpcHandlersLive, ServerRpcs } from "./RpcHandlers.ts"
import { isolatedGit, seedRepository, tempFolder, writeFile } from "./test/TestGit.ts"
import {
  asks,
  brief,
  ended,
  logged,
  newSession,
  says,
  startTurn,
  testChecker,
  text
} from "./test/TestManager.ts"
import { refuse, seedProject } from "./test/TestStores.ts"
import { HideDefects, Shutdown } from "@kunkodo/local-server"
import { UpdateLog } from "./UpdateLog.ts"

// The real handlers, manager and stores, with a fake agent and fake worktrees.
const TestHandlers = RpcHandlersLive.pipe(
  Layer.provideMerge(HideDefects.layer("Agent Manager")),
  Layer.provideMerge(Shutdown.layer("Agent Manager")),
  Layer.provideMerge(Repositories.layerNoDeps),
  Layer.provideMerge(Git.layerWith(isolatedGit)),
  Layer.provide(WorkflowManager.layer),
  Layer.provide(testForgeWrites),
  Layer.provideMerge(testChecker())
)

const makeClient = RpcTest.makeClient(ServerRpcs, { disableFatalDefects: true })

const noSession = SessionIdSchema.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const noProject = ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")

/** The tag of the typed error a call fails with. */
const failure = <A, E extends { readonly _tag: string }, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Effect.flip,
    Effect.map((error) => error._tag)
  )

/** Makes every read and write of a table fail, as a broken database would. */
const breakTable = Effect.fn("breakTable")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`PRAGMA legacy_alter_table = ON`
  yield* sql`ALTER TABLE ${sql(table)} RENAME TO ${sql(`${table}_broken`)}`
})

layer(TestHandlers, { buildPerTest: true })("Agent Manager RPC handlers", (it) => {
  it.effect("Health reports ok and the package version", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      assert.deepStrictEqual(yield* client.Health(), {
        status: "ok",
        version: packageJson.version
      })
    })
  )

  it.effect("pages active workflow enablements and includes retired ones only when requested", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const sql = yield* SqlClient.SqlClient
      yield* sql`
        WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 102)
        INSERT INTO workflow_enablements (id, value, definition, request_key, request_version)
        SELECT n, json_object(
          'id', printf('01a29e15-8a35-7399-a92d-%012d', n),
          'workflowId', '01a29e15-8a35-7399-a92d-bd877c493731',
          'workstreamId', printf('01a29e15-8a35-7399-a92d-%012d', n),
          'projectId', '01a29e15-8a35-7399-a92d-bd877c493733',
          'workflowName', 'Example', 'version', 1, 'enabled', json(CASE n WHEN 102 THEN 'false' ELSE 'true' END),
          'syncing', json('false'), 'declinedVersion', NULL
        ), '{"name":"Example","trigger":{"type":"manual"},"steps":[{"type":"agent","id":"run","agent":"claude","mode":"default","prompt":"Hello","session":"new"}]}',
        CAST(n AS TEXT), 1 FROM ids
      `
      const first = yield* client.ListWorkflowEnablements({})
      assert.strictEqual(first.enablements.length, 100)
      const rest = yield* client.ListWorkflowEnablements({ after: first.next! })
      assert.strictEqual(rest.enablements.length, 1)
      assert.isNull(rest.next)
      const history = yield* client.ListWorkflowEnablements({
        after: first.next!,
        includeDisabled: true
      })
      assert.deepStrictEqual(
        history.enablements.map(({ enabled }) => enabled),
        [true, false]
      )
      const workstreamId = WorkstreamId.make("01a29e15-8a35-7399-a92d-bd877c493734")
      yield* sql`
        UPDATE workflow_enablements
        SET value = json_set(value, '$.workflowId', json_extract(value, '$.id'), '$.workstreamId', ${workstreamId})
      `
      const { pins, next } = yield* client.ListSoloWorkflowExportPins({ workstreamId })
      assert.lengthOf(pins, 100)
      assert(next !== undefined)
      const remaining = yield* client.ListSoloWorkflowExportPins({ workstreamId, after: next })
      assert.deepStrictEqual(
        remaining.pins.map(({ active }) => active),
        [true, false]
      )
      assert.isUndefined(remaining.next)
    })
  )

  it.effect("Shutdown answers, and asks the server to stop", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const shutdown = yield* Shutdown
      const waiting = yield* shutdown.requested.pipe(Effect.forkChild({ startImmediately: true }))
      assert.isUndefined(waiting.pollUnsafe())
      assert.deepStrictEqual(yield* client.Shutdown(), {})
      yield* Fiber.join(waiting)
    })
  )

  it.effect("registers a repository by its canonical path, once, and lists it", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const path = yield* seedRepository
      yield* writeFile(path, "src/index.ts")

      const project = yield* client.RegisterProject({ name: "mine", path: `${path}/src` })
      assert.strictEqual(project.path, path)
      assert.strictEqual(project.name, "mine")
      assert.deepStrictEqual(yield* client.ListProjects({}), [project])

      const again = yield* client
        .RegisterProject({ name: "again", path: `${path}/` })
        .pipe(Effect.flip)
      assert(again._tag === "ProjectAlreadyRegistered")
      assert.strictEqual(again.projectId, project.id)
    })
  )

  it.effect("refuses to register what is not a checkout, without git's own words", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const git = yield* Git
      const folder = yield* tempFolder
      const register = (path: string) =>
        client.RegisterProject({ name: "p", path }).pipe(Effect.flip)

      const plain = yield* register(folder)
      assert.instanceOf(plain, NotGitRepository)
      assert.strictEqual(plain.path, folder)

      yield* git.run(folder, ["init", "--quiet", "--bare"])
      const bare = yield* register(folder)
      assert(bare._tag === "GitError")
      assert.match(bare.message, /is a bare git repository/)

      const broken = yield* seedRepository
      yield* writeFile(broken, ".git/config", "secret nonsense")
      const failed = yield* register(broken)
      assert(failed._tag === "GitError")
      assert.match(failed.message, /^git rev-parse failed with exit code 128 in /)
      assert.notMatch(failed.message, /fatal|config line/)

      const path = yield* seedRepository
      yield* refuse("INSERT ON projects")
      assert.strictEqual((yield* register(path))._tag, "StoreError")
    })
  )

  it.effect("removes a project without an open session, and can still list it", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const session = yield* newSession()
      const { projectId } = session
      assert.strictEqual(
        yield* failure(client.RemoveProject({ projectId })),
        "ProjectHasOpenSessions"
      )
      yield* client.CloseSession({ sessionId: session.id })
      yield* client.RemoveProject({ projectId })
      assert.strictEqual(yield* failure(client.RemoveProject({ projectId })), "ProjectNotFound")

      assert.deepStrictEqual(yield* client.ListProjects({}), [])
      const all = yield* client.ListProjects({ includeRemoved: true })
      assert.deepStrictEqual(
        all.map(({ id, removedAt }) => [id, removedAt !== undefined]),
        [[projectId, true]]
      )
      // Its sessions are still listed.
      assert.deepStrictEqual(
        (yield* client.ListSessions({ projectId })).map(({ id }) => id),
        [session.id]
      )
    })
  )

  it.effect("reports an agent's status, and that an agent has no driver", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const driver = yield* FakeDriver
      assert.deepStrictEqual(yield* client.GetAgentStatus({ agent: "claude" }), driver.agentStatus)
      const error = yield* client.GetAgentStatus({ agent: "codex" }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "AgentError")
      assert.strictEqual(error.message, "This Agent Manager has no driver for codex")
    })
  )

  it.effect("creates a session as asked, gets it and lists it", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const { id: projectId } = yield* seedProject()
      const other = yield* newSession()
      const session = yield* client.CreateSession({
        projectId,
        agent: "claude",
        title: "Fix it",
        checkout: "shared",
        model: "opus",
        mode: "plan"
      })
      assert.strictEqual(session.title, "Fix it")
      assert.strictEqual(session.checkout.type, "shared")
      assert.deepStrictEqual(session.config, { model: "opus", mode: "plan" })
      assert.deepStrictEqual(yield* client.GetSession({ sessionId: session.id }), session)
      assert.deepStrictEqual(yield* client.ListSessions({ projectId }), [session])
      assert.deepStrictEqual(
        (yield* client.ListSessions({})).map(({ id }) => id),
        [other.id, session.id]
      )
      assert.strictEqual(
        yield* failure(client.ListSessions({ projectId: noProject })),
        "ProjectNotFound"
      )
    })
  )

  it.effect("fails to create a session with the error that says why", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const driver = yield* FakeDriver
      const checkouts = yield* FakeCheckouts
      const { id: projectId } = yield* seedProject()
      const fails = failure(client.CreateSession({ projectId, agent: "claude" }))

      assert.strictEqual(
        yield* failure(client.CreateSession({ projectId: noProject, agent: "claude" })),
        "ProjectNotFound"
      )
      assert.strictEqual(
        yield* failure(client.CreateSession({ projectId, agent: "codex" })),
        "AgentError"
      )
      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "yolo" })
      assert.strictEqual(yield* fails, "InvalidConfigOption")

      const ready = driver.agentStatus
      driver.agentStatus = { found: false, requiredVersion: "1.0.0", loggedIn: false }
      assert.strictEqual(yield* fails, "AgentCliMissing")
      const found = { found: true, path: "/fake/claude", requiredVersion: "2.0.0" } as const
      driver.agentStatus = { ...found, version: "1.0.0", loggedIn: true }
      assert.strictEqual(yield* fails, "AgentCliTooOld")
      driver.agentStatus = { ...found, version: "2.0.0", loggedIn: false }
      assert.strictEqual(yield* fails, "AgentNotLoggedIn")
      driver.agentStatus = ready

      checkouts.failCreate = new NotGitRepository({ path: "/repos/kunkodo" })
      assert.strictEqual(yield* fails, "NotGitRepository")
      checkouts.failCreate = new WorktreeError({ message: "no commits" })
      assert.strictEqual(yield* fails, "WorktreeError")
      yield* refuse("INSERT ON sessions")
      assert.strictEqual(yield* fails, "StoreError")
      assert.deepStrictEqual(yield* client.ListSessions({}), [])
    })
  )

  it.effect("runs a turn: prompt, live updates, a permission, and the rest", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const driver = yield* FakeDriver
      const { id: sessionId } = yield* newSession()
      const watching = yield* client.SessionUpdates({ sessionId }).pipe(
        Stream.map(({ update }) => brief(update)),
        Stream.takeUntil((line) => line.startsWith("idle")),
        Stream.runCollect,
        Effect.forkChild
      )

      const prompt = { sessionId, prompt: text("go"), idempotencyKey: "key" }
      const before = yield* client.GetSession({ sessionId })
      const sent = yield* client.PromptSession(prompt)
      const { messageId } = sent
      assert.strictEqual(sent.cursor, before.headCursor + 1)
      assert.deepStrictEqual(yield* client.PromptSession(prompt), sent)
      const agent = yield* driver.nextSession
      assert.strictEqual((yield* agent.nextTurn).messageId, messageId)
      agent.emit(says("working"))
      agent.emit(asks("touch"))
      yield* logged(sessionId, "requires_action")

      const [request] = yield* client.ListPendingPermissionRequests({ sessionId })
      assert.isDefined(request)
      const answer = (optionId: string) =>
        client.AnswerPermissionRequest({
          requestId: request.id,
          outcome: { outcome: "selected", optionId }
        })
      assert.strictEqual(yield* failure(answer("maybe")), "InvalidPermissionOption")
      yield* answer("yes")
      assert.strictEqual(yield* failure(answer("no")), "PermissionAlreadyAnswered")
      assert.deepStrictEqual(yield* client.ListPendingPermissionRequests({ sessionId }), [])
      agent.emit(ended)

      const lines = yield* Fiber.join(watching)
      assert.deepStrictEqual(lines, [
        "user: go",
        "running",
        "agent: working",
        "asked: Run touch?",
        "requires_action",
        "answered: yes",
        "running",
        "idle: end_turn"
      ])
      const { updates, headCursor } = yield* client.ReadSessionUpdates({
        sessionId,
        afterCursor: 6,
        limit: 1
      })
      assert.deepStrictEqual(
        updates.map(({ cursor, update }) => [cursor, brief(update)]),
        [[7, "running"]]
      )
      assert.strictEqual(headCursor, 8)
      assert.strictEqual(
        yield* failure(
          client.AnswerPermissionRequest({
            requestId: PermissionRequestId.make(noSession),
            outcome: { outcome: "cancelled" }
          })
        ),
        "PermissionRequestNotFound"
      )
    })
  )

  it.effect("answers a permission with the cursor of its resolution, or with nothing", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const { id: sessionId } = yield* newSession()
      const agent = yield* startTurn(sessionId)
      agent.emit(asks("one"))
      agent.emit(asks("two"))
      yield* logged(sessionId, "asked: Run two?")
      const [one, two] = yield* client.ListPendingPermissionRequests({ sessionId })
      assert.isDefined(one)
      assert.isDefined(two)
      const yes = { outcome: "selected", optionId: "yes" } as const

      const { cursor } = yield* client.ResolvePermissionRequest({ requestId: one.id, outcome: yes })
      const { updates } = yield* client.ReadSessionUpdates({
        sessionId,
        afterCursor: cursor - 1,
        limit: 1
      })
      assert.deepStrictEqual(
        updates.map(({ update }) => update),
        [{ sessionUpdate: "permission_resolved", requestId: one.id, outcome: yes }]
      )
      // The call of earlier clients does the same, and still answers nothing.
      assert.isUndefined(yield* client.AnswerPermissionRequest({ requestId: two.id, outcome: yes }))
      assert.strictEqual((yield* client.GetSession({ sessionId })).state, "running")

      const again = client.ResolvePermissionRequest({ requestId: one.id, outcome: yes })
      assert.strictEqual(yield* failure(again), "PermissionAlreadyAnswered")
      const wrong = { outcome: "selected", optionId: "maybe" } as const
      agent.emit(asks("three"))
      yield* logged(sessionId, "asked: Run three?")
      const [three] = yield* client.ListPendingPermissionRequests({ sessionId })
      assert.isDefined(three)
      assert.strictEqual(
        yield* failure(client.ResolvePermissionRequest({ requestId: three.id, outcome: wrong })),
        "InvalidPermissionOption"
      )
      assert.strictEqual(
        yield* failure(
          client.ResolvePermissionRequest({
            requestId: PermissionRequestId.make(noSession),
            outcome: yes
          })
        ),
        "PermissionRequestNotFound"
      )
    })
  )

  it.effect("renames a session", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const { id: sessionId, headCursor } = yield* newSession()
      const renamed = yield* client.RenameSession({ sessionId, title: "A name" })
      assert.strictEqual(renamed.title, "A name")
      assert.strictEqual(renamed.headCursor, headCursor + 1)
      assert.deepStrictEqual(yield* client.GetSession({ sessionId }), renamed)
      assert.strictEqual(
        yield* failure(client.RenameSession({ sessionId: noSession, title: "A name" })),
        "SessionNotFound"
      )
      yield* breakTable("session_updates")
      assert.strictEqual(
        yield* failure(client.RenameSession({ sessionId, title: "Another" })),
        "StoreError"
      )
    })
  )

  it.effect("lists an agent's modes and models, and keeps the engineer's default mode", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const driver = yield* FakeDriver
      const project = yield* seedProject()
      const agent = "claude"

      assert.deepStrictEqual(yield* client.GetAgentOptions({ agent }), {
        modes: driver.modes,
        models: driver.models,
        modelsFrom: "agent"
      })
      assert.strictEqual(yield* failure(client.GetAgentOptions({ agent: "codex" })), "AgentError")

      const standard = { mode: "default", standardMode: "default" }
      assert.deepStrictEqual(yield* client.GetAgentDefaults({ agent }), standard)
      const chosen = yield* client.SetAgentDefaultMode({ agent, mode: "auto" })
      assert.deepStrictEqual(chosen, { ...standard, mode: "auto" })
      assert.deepStrictEqual(yield* client.GetAgentDefaults({ agent }), chosen)
      const session = yield* client.CreateSession({ projectId: project.id, agent })
      assert.strictEqual(session.config.mode, "auto")

      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "yolo" })
      assert.strictEqual(
        yield* failure(client.SetAgentDefaultMode({ agent, mode: "yolo" })),
        "InvalidConfigOption"
      )
      for (const call of [
        client.GetAgentDefaults({ agent: "codex" }),
        client.SetAgentDefaultMode({ agent: "codex", mode: "auto" })
      ]) {
        assert.strictEqual(yield* failure(call), "AgentError")
      }
      yield* breakTable("agent_defaults")
      assert.strictEqual(yield* failure(client.GetAgentDefaults({ agent })), "StoreError")
      assert.strictEqual(
        yield* failure(client.SetAgentDefaultMode({ agent, mode: "plan" })),
        "StoreError"
      )
    })
  )

  it.effect("streams the list of sessions, and goes on from where a client was", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const first = yield* newSession({ title: "First" })
      const untilCaughtUp = (after?: { storeId: string; revision: number }) =>
        client.SessionListUpdates(after === undefined ? {} : { after }).pipe(
          Stream.takeUntil((update) => update.type === "caught_up"),
          Stream.runCollect
        )

      const all = yield* untilCaughtUp()
      const end = all.at(-1)
      assert(end?.type === "caught_up")
      assert.isTrue(end.snapshot)
      assert.deepStrictEqual(all.slice(0, -1), [
        {
          type: "session",
          revision: 1,
          session: { ...first, pendingPermissions: 0, pendingQuestions: 0 }
        }
      ])

      // Live, from the cursor: a session that asks for something.
      const live = yield* client.SessionListUpdates({ after: end.cursor }).pipe(
        Stream.filter((update) => update.type === "session"),
        Stream.takeUntil(({ session }) => session.pendingPermissions === 1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true })
      )
      const second = yield* newSession({ title: "Second" })
      const agent = yield* startTurn(second.id)
      agent.emit(asks("touch"))
      const last = (yield* Fiber.join(live)).at(-1)
      assert.isDefined(last)
      assert.deepStrictEqual(
        [last.session.id, last.session.state, last.session.pendingPermissions],
        [second.id, "requires_action", 1]
      )

      // A client that was away gets what changed meanwhile, and nothing else.
      const since = yield* untilCaughtUp(end.cursor)
      assert.deepStrictEqual(
        since.map((update) =>
          update.type === "session"
            ? update.session.id
            : update.type === "caught_up" && !update.snapshot
              ? "caught up, from the cursor"
              : update.type
        ),
        [second.id, "caught up, from the cursor"]
      )
      yield* breakTable("store_identity")
      assert.strictEqual(yield* failure(untilCaughtUp()), "StoreError")
    })
  )

  it.effect("returns at most a thousand updates, whatever the client asks for", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const log = yield* UpdateLog
      const { id: sessionId } = yield* newSession()
      yield* Effect.forEach(
        Array.from({ length: maxPageSize + 1 }),
        () =>
          log.append(sessionId, { sessionUpdate: "notice", severity: "info", title: "Something" }),
        { discard: true }
      )
      const page = yield* client.ReadSessionUpdates({ sessionId, limit: 1_000_000 })
      assert.strictEqual(page.updates.length, maxPageSize)
      assert.strictEqual(page.headCursor, maxPageSize + 1)
    })
  )

  it.effect("changes the config, cancels and closes", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const driver = yield* FakeDriver
      const { id: sessionId } = yield* newSession()
      const setMode = client.SetSessionConfig({ sessionId, configId: "mode", value: "plan" })
      assert.strictEqual((yield* setMode).config.mode, "plan")
      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "plan" })
      assert.strictEqual(yield* failure(setMode), "InvalidConfigOption")

      const agent = yield* startTurn(sessionId)
      yield* client.CancelSession({ sessionId })
      assert.strictEqual(agent.interrupts, 1)
      assert.strictEqual((yield* client.GetSession({ sessionId })).state, "idle")

      const closed = yield* client.CloseSession({ sessionId })
      assert.isDefined(closed.closedAt)
      assert.deepStrictEqual(yield* client.CloseSession({ sessionId }), closed)
      assert.strictEqual(yield* failure(setMode), "SessionClosed")
      assert.strictEqual(yield* failure(client.CancelSession({ sessionId })), "SessionClosed")
      assert.strictEqual(
        yield* failure(client.PromptSession({ sessionId, prompt: text("more") })),
        "SessionClosed"
      )
    })
  )

  it.effect("removes a closed session's worktree, or says why not", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const checkouts = yield* FakeCheckouts
      const { id: sessionId, checkout } = yield* newSession()
      const remove = client.RemoveSessionWorktree({ sessionId })
      assert.strictEqual(yield* failure(remove), "SessionNotClosed")
      yield* client.CloseSession({ sessionId })
      checkouts.failRemove = new WorktreeHasUncommittedChanges({ sessionId, path: checkout.path })
      assert.strictEqual(yield* failure(remove), "WorktreeHasUncommittedChanges")
      checkouts.failRemove = new WorktreeError({ message: "The worktree is locked." })
      assert.strictEqual(yield* failure(remove), "WorktreeError")
      yield* remove
      assert.strictEqual(checkouts.worktrees.size, 0)
      // It has none any more.
      assert.strictEqual(yield* failure(remove), "SessionHasNoWorktree")
    })
  )

  it.effect("does not know a session that was never made", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const sessionId: SessionId = noSession
      const calls = {
        get: failure(client.GetSession({ sessionId })),
        prompt: failure(client.PromptSession({ sessionId, prompt: text("go") })),
        cancel: failure(client.CancelSession({ sessionId })),
        close: failure(client.CloseSession({ sessionId })),
        config: failure(client.SetSessionConfig({ sessionId, configId: "mode", value: "plan" })),
        read: failure(client.ReadSessionUpdates({ sessionId, limit: 1 })),
        updates: failure(client.SessionUpdates({ sessionId }).pipe(Stream.runDrain)),
        pending: failure(client.ListPendingPermissionRequests({ sessionId })),
        remove: failure(client.RemoveSessionWorktree({ sessionId }))
      }
      for (const [name, call] of Object.entries(calls)) {
        assert.strictEqual(yield* call, "SessionNotFound", name)
      }
    })
  )

  it.effect("says that the database failed, and not how", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const { id: sessionId, projectId } = yield* newSession()
      yield* breakTable("sessions")
      const outcome = { outcome: "cancelled" } as const
      const calls = {
        createSession: client.CreateSession({ projectId, agent: "claude" }),
        listSessions: client.ListSessions({}),
        get: client.GetSession({ sessionId }),
        prompt: client.PromptSession({ sessionId, prompt: text("go") }),
        cancel: client.CancelSession({ sessionId }),
        close: client.CloseSession({ sessionId }),
        config: client.SetSessionConfig({ sessionId, configId: "mode", value: "plan" }),
        read: client.ReadSessionUpdates({ sessionId, limit: 1 }),
        updates: client.SessionUpdates({ sessionId }).pipe(Stream.runDrain),
        pending: client.ListPendingPermissionRequests({ sessionId }),
        removeWorktree: client.RemoveSessionWorktree({ sessionId }),
        removeProject: client.RemoveProject({ projectId })
      }
      const check = Effect.fn("check")(function* (
        name: string,
        call: Effect.Effect<unknown, object>
      ) {
        const error = yield* Effect.flip(call)
        assert("_tag" in error && "message" in error, name)
        assert.strictEqual(error._tag, "StoreError", name)
        assert.match(String(error.message), /^\w+\.\w+: database error \(\w+\)$/, name)
      })
      for (const [name, call] of Object.entries(calls)) yield* check(name, call)

      yield* breakTable("projects")
      yield* check("listProjects", client.ListProjects({}))
      yield* breakTable("permission_requests")
      yield* check(
        "answer",
        client.AnswerPermissionRequest({ requestId: PermissionRequestId.make(noSession), outcome })
      )
    })
  )

  it.effect("keeps what a defect says to itself, and goes on working", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const driver = yield* FakeDriver
      Object.defineProperty(driver, "agentStatus", {
        get() {
          throw new Error("secret native session id")
        }
      })
      const exit = yield* client.GetAgentStatus({ agent: "claude" }).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.strictEqual(
        Cause.squash(exit.cause),
        "Something went wrong in the Agent Manager. Its log has the details."
      )
      assert.strictEqual((yield* client.Health()).status, "ok")
    })
  )
})
