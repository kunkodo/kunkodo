import { assert, layer } from "@effect/vitest"
import {
  AgentError,
  InvalidConfigOption,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, References, Stream } from "effect"
import { FakeCheckouts } from "./test/FakeCheckouts.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { SessionManager } from "./SessionManager.ts"
import { newSession, quiet, TestManager, text, transcript } from "./test/TestManager.ts"
import { allow, refuse, seedProject } from "./test/TestStores.ts"

layer(TestManager, { buildPerTest: true })("SessionManager", (it) => {
  it.effect("creates a session on a worktree of its own, and starts no agent", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      const driver = yield* FakeDriver
      const project = yield* seedProject()

      const session = yield* manager.create({ projectId: project.id, agent: "claude" })

      assert.deepStrictEqual(session.checkout, {
        type: "worktree",
        path: `/data/worktrees/${session.id}`,
        branch: `kunkodo/${session.id}`,
        removed: false
      })
      assert.deepStrictEqual(session.config, driver.defaultConfig)
      assert.strictEqual(session.state, "idle")
      assert.deepStrictEqual(yield* manager.get(session.id), session)
      assert.deepStrictEqual(yield* manager.list(), [session])
      assert.deepStrictEqual([...checkouts.worktrees], [session.checkout.path])
      yield* quiet
      assert.strictEqual(driver.opens.length, 0)
    })
  )

  it.effect("creates a session with everything chosen, on the shared checkout", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      const project = yield* seedProject()

      const session = yield* manager.create({
        projectId: project.id,
        agent: "claude",
        title: "Fix the build",
        checkout: "shared",
        model: "opus",
        mode: "plan"
      })

      assert.strictEqual(session.title, "Fix the build")
      assert.deepStrictEqual(session.checkout, { type: "shared", path: project.path })
      assert.deepStrictEqual(session.config, { model: "opus", mode: "plan" })
      assert.strictEqual(checkouts.worktrees.size, 0)
    })
  )

  it.effect("checks what it can before it makes anything", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const projects = yield* ProjectStore
      const checkouts = yield* FakeCheckouts
      const driver = yield* FakeDriver
      const project = yield* seedProject()
      const removed = yield* seedProject("/repos/removed")
      yield* projects.remove(removed.id)
      const options = { projectId: project.id, agent: "claude" } as const
      const tagOf = (attempt: ReturnType<typeof manager.create>) =>
        Effect.map(Effect.flip(attempt), ({ _tag }) => _tag)

      assert.strictEqual(
        yield* tagOf(manager.create({ ...options, projectId: removed.id })),
        "ProjectNotFound"
      )
      assert.strictEqual(yield* tagOf(manager.create({ ...options, agent: "codex" })), "AgentError")
      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "yolo" })
      assert.strictEqual(
        yield* tagOf(manager.create({ ...options, mode: "yolo" })),
        "InvalidConfigOption"
      )

      const found = { found: true, path: "/bin/claude", requiredVersion: "2.1.326" } as const
      for (const [status, tag] of [
        [{ found: false, requiredVersion: "2.1.326", loggedIn: false }, "AgentCliMissing"],
        [{ ...found, version: "2.1.99", loggedIn: true }, "AgentCliTooOld"],
        [{ ...found, version: "2.1.326", loggedIn: false }, "AgentNotLoggedIn"]
      ] as const) {
        driver.agentStatus = status
        assert.strictEqual(yield* tagOf(manager.create(options)), tag)
        assert.deepStrictEqual(yield* manager.agentStatus("claude"), status)
      }

      assert.strictEqual(checkouts.worktrees.size, 0)
      assert.deepStrictEqual(yield* manager.list(), [])
      driver.agentStatus = { ...found, version: "2.10.0", loggedIn: true }
      yield* manager.create(options)
    })
  )

  it.effect("leaves no worktree and no session when creating one fails part-way", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const projects = yield* ProjectStore
      const checkouts = yield* FakeCheckouts
      const project = yield* seedProject()
      const create = manager.create({ projectId: project.id, agent: "claude" })
      const nothingLeft = Effect.gen(function* () {
        assert.strictEqual(checkouts.worktrees.size, 0)
        assert.deepStrictEqual(yield* manager.list(), [])
      })

      checkouts.failCreate = new WorktreeError({ message: "disk full" })
      assert.strictEqual((yield* Effect.flip(create))._tag, "WorktreeError")
      yield* nothingLeft

      // The project goes while git is at work.
      checkouts.holdCreate = Effect.orDie(projects.remove(project.id))
      assert.strictEqual((yield* Effect.flip(create))._tag, "ProjectNotFound")
      yield* nothingLeft

      delete checkouts.holdCreate
      const other = yield* seedProject("/repos/other")
      yield* refuse("INSERT ON sessions")
      const refused = manager.create({ projectId: other.id, agent: "claude" })
      assert.strictEqual((yield* Effect.flip(refused))._tag, "StoreError")
      yield* nothingLeft
    })
  )

  it.effect("finishes creating a session whose caller went away while git was at work", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      const project = yield* seedProject()
      const reached = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      checkouts.holdCreate = Deferred.succeed(reached, undefined).pipe(
        Effect.andThen(Deferred.await(go))
      )

      const caller = yield* Effect.forkChild(
        manager.create({ projectId: project.id, agent: "claude" })
      )
      yield* Deferred.await(reached)
      const gone = yield* Effect.forkChild(Fiber.interrupt(caller), { startImmediately: true })
      yield* Deferred.succeed(go, undefined)
      yield* Fiber.join(gone)

      const [session] = yield* manager.list()
      assert.deepStrictEqual([...checkouts.worktrees], [session?.checkout.path])
    })
  )

  it.effect("tells the user when the repository's hook failed", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      checkouts.hookFailure = "npm: command not found"

      const session = yield* newSession()

      assert.deepStrictEqual(yield* transcript(session.id), [
        "warning: The repository's post-checkout hook failed"
      ])
      assert.strictEqual(session.headCursor, 1)
      assert.deepStrictEqual(yield* manager.get(session.id), session)
    })
  )

  it.effect("wakes whoever already follows the session for that notice", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      checkouts.hookFailure = "npm: command not found"
      const creating = yield* newSession().pipe(
        Effect.provideService(References.MaxOpsBeforeYield, 1),
        Effect.forkChild({ startImmediately: true })
      )
      let found = yield* manager.list()
      while (found.length === 0) {
        yield* Effect.yieldNow
        found = yield* manager.list()
      }
      const [session] = found
      assert.isDefined(session)
      assert.strictEqual(session.headCursor, 0)
      const follower = yield* manager
        .updates(session.id)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }))
      yield* Fiber.join(creating)
      assert.strictEqual((yield* Fiber.join(follower)).length, 1)
    })
  )

  it.effect("lists one project's sessions, also once it is removed", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const manager = yield* SessionManager
      const projects = yield* ProjectStore
      const { id, projectId } = yield* newSession()
      yield* newSession()
      const closed = yield* manager.close(id)
      yield* projects.remove(projectId)

      assert.deepStrictEqual(yield* manager.list({ projectId }), [closed])
      const unknown = manager.list({ projectId: yield* ids.projectId })
      assert.strictEqual((yield* Effect.flip(unknown))._tag, "ProjectNotFound")
    })
  )

  it.effect("removes a closed session's worktree, once", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      const { id, checkout } = yield* newSession()
      const remove = manager.removeWorktree(id)

      assert.strictEqual((yield* Effect.flip(remove))._tag, "SessionNotClosed")
      yield* manager.close(id)
      checkouts.failRemove = new WorktreeHasUncommittedChanges({
        sessionId: id,
        path: checkout.path
      })
      assert.strictEqual((yield* Effect.flip(remove))._tag, "WorktreeHasUncommittedChanges")
      assert.strictEqual(checkouts.worktrees.size, 1)

      // Two clients at once: one removes it, the other is told it is gone.
      const results = yield* Effect.all([Effect.result(remove), Effect.result(remove)], {
        concurrency: "unbounded"
      })
      assert.deepStrictEqual(results.map(({ _tag }) => _tag).toSorted(), ["Failure", "Success"])
      assert.strictEqual((yield* Effect.flip(remove))._tag, "SessionHasNoWorktree")
      assert.strictEqual(checkouts.worktrees.size, 0)
      assert.deepStrictEqual(yield* transcript(id), ["closed", "info"])
    })
  )

  it.effect("keeps a worktree while an agent may still be running in it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const checkouts = yield* FakeCheckouts
      const { id } = yield* newSession()
      yield* manager.prompt(id, text("go"))
      yield* driver.nextSession
      const failure = new AgentError({ agent: "claude", message: "It will not end." })
      driver.failEndLeftovers = failure
      yield* manager.close(id)

      driver.failEndLeftovers = failure
      const refused = yield* Effect.flip(manager.removeWorktree(id))
      assert.strictEqual(refused._tag, "WorktreeError")
      assert.strictEqual(checkouts.worktrees.size, 1)

      yield* manager.removeWorktree(id)
      assert.strictEqual(checkouts.worktrees.size, 0)
    })
  )

  it.effect("keeps a worktree that a registered project is in", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const projects = yield* ProjectStore
      const checkouts = yield* FakeCheckouts
      const { id, checkout } = yield* newSession()
      yield* manager.close(id)
      const remove = manager.removeWorktree(id)
      // Next to it, not in it.
      yield* seedProject(`${checkout.path}-2`)

      for (const path of [checkout.path, `${checkout.path}/packages/app`]) {
        const project = yield* seedProject(path)
        const other = yield* manager.create({
          projectId: project.id,
          agent: "claude",
          checkout: "shared"
        })
        const refused = yield* Effect.flip(remove)
        assert.strictEqual(refused._tag, "WorktreeError")
        assert.include(refused.message, `"${project.name}" is registered at ${path}`)
        assert.include(refused.message, "Remove that project first.")
        assert.isTrue(checkouts.worktrees.has(checkout.path))

        // Which the user cannot do while a session runs there.
        const busy = yield* Effect.flip(projects.remove(project.id))
        assert.strictEqual(busy._tag, "ProjectHasOpenSessions")
        yield* manager.close(other.id)
        yield* projects.remove(project.id)
      }

      yield* remove
      assert.isFalse(checkouts.worktrees.has(checkout.path))
      assert.deepStrictEqual(yield* transcript(id), ["closed", "info"])
    })
  )

  it.effect("says so when a project was registered in the worktree as it was removed", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      const { id, checkout } = yield* newSession()
      yield* manager.close(id)
      checkouts.holdRemove = Effect.suspend(() => Effect.orDie(lateProject))
      const context = yield* Effect.context<ProjectStore | IdGenerator>()
      const lateProject = seedProject(checkout.path).pipe(Effect.provideContext(context))

      yield* manager.removeWorktree(id)

      const removed = (yield* manager.get(id)).checkout
      assert.isTrue(removed.type === "worktree" && removed.removed)
      assert.deepStrictEqual(yield* transcript(id), [
        "closed",
        "info",
        'warning: The folder of the project "kunkodo" is gone'
      ])
    })
  )

  it.effect("can remove a worktree again when recording the removal failed", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      yield* manager.close(id)
      yield* refuse("UPDATE OF checkout ON sessions")
      assert.strictEqual((yield* Effect.flip(manager.removeWorktree(id)))._tag, "StoreError")
      yield* allow
      yield* manager.removeWorktree(id)
      const { checkout } = yield* manager.get(id)
      assert.isTrue(checkout.type === "worktree" && checkout.removed)
    })
  )

  it.effect("fails with SessionNotFound for a session that does not exist", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const manager = yield* SessionManager
      const id = yield* ids.sessionId
      for (const attempt of [
        Effect.flip(manager.get(id)),
        Effect.flip(manager.prompt(id, [{ type: "text", text: "hello" }])),
        Effect.flip(manager.cancel(id)),
        Effect.flip(manager.close(id)),
        Effect.flip(manager.setConfig(id, "mode", "plan")),
        Effect.flip(manager.readUpdates(id, { limit: 1 })),
        Effect.flip(manager.listPendingPermissions(id)),
        Effect.flip(manager.removeWorktree(id))
      ]) {
        assert.strictEqual((yield* attempt)._tag, "SessionNotFound")
      }
    })
  )
})
