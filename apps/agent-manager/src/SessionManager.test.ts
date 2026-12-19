import { NodeServices } from "@effect/platform-node"
import { assert, it as test, layer } from "@effect/vitest"
import {
  AgentError,
  InvalidConfigOption,
  WorktreeError,
  WorktreeHasUncommittedChanges,
  WorkstreamId
} from "@kunkodo/protocol"
import { Clock, Deferred, Duration, Effect, Fiber, Logger, References, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { AgentDefaultsStore } from "./AgentDefaultsStore.ts"
import { FakeCheckouts } from "./test/FakeCheckouts.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { ProjectStore } from "./ProjectStore.ts"
import { fallbackKeptFor, modelsKeptFor, SessionManager, statusKeptFor } from "./SessionManager.ts"
import {
  asks,
  ended,
  logged,
  managerAt,
  newSession,
  quiet,
  startTurn,
  TestManager,
  text,
  transcript
} from "./test/TestManager.ts"
import { allow, interleaved, refuse, seedProject, tempDataDir } from "./test/TestStores.ts"

test.effect(
  "publishes a session before its workstream attempt finishes and dispatches its first prompt once",
  () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const attached = {
        type: "attached",
        workstreamId: WorkstreamId.make("01a28c92-e3d4-75c9-ad5b-5d05d75f3805"),
        cursor: 2
      } as const
      const checking = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      let writes = 0
      const coordinator = fakeCoordinator((_id, _choice, title) =>
        Effect.gen(function* () {
          writes++
          assert.strictEqual(title, "a".repeat(199))
          yield* Deferred.succeed(checking, undefined)
          yield* Deferred.await(proceed)
          return attached
        })
      )
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const project = yield* seedProject()
        const prompt = text(`\r\n  \t\n  ${"a".repeat(199)}😀\r\nDetails`)
        const input = {
          agent: "claude",
          projectId: project.id,
          title: "Ignored legacy title",
          firstPrompt: { prompt, idempotencyKey: "creation", workstream: { type: "new" } }
        } as const
        const caughtUp = yield* Deferred.make<void>()
        const list = yield* manager.listUpdates().pipe(
          Stream.tap((update) =>
            update.type === "caught_up" ? Deferred.succeed(caughtUp, undefined) : Effect.void
          ),
          Stream.filter((update) => update.type === "session"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild
        )
        yield* Deferred.await(caughtUp)
        const creator = yield* Effect.forkChild(manager.create(input))
        yield* Deferred.await(checking)
        const [listed] = yield* Fiber.join(list)
        assert(listed?.type === "session")
        const committed = listed.session
        assert.strictEqual(committed.title, "a".repeat(199))
        assert.strictEqual(committed.headCursor, 1)
        // The list says the attempt is not known yet, never that there is none.
        assert.deepStrictEqual(committed.workstreamStart, { type: "failed", reason: "unconfirmed" })
        const { updates } = yield* manager.readUpdates(committed.id, { limit: 10 })
        const first = updates[0]?.update
        assert(first?.sessionUpdate === "user_message")
        assert.deepStrictEqual(first.content, prompt)
        assert.strictEqual(driver.opens.length, 0)

        const retry = yield* Effect.forkChild(
          manager.create({
            ...input,
            firstPrompt: {
              ...input.firstPrompt,
              prompt: text("Different"),
              workstream: { type: "none" }
            }
          })
        )
        yield* Deferred.succeed(proceed, undefined)
        assert.deepStrictEqual((yield* Fiber.join(creator)).workstream, attached)
        const repeated = yield* Fiber.join(retry)
        assert.strictEqual(repeated.id, committed.id)
        assert.deepStrictEqual(repeated.workstream, attached)
        assert.strictEqual(writes, 1)
        // Its summary is sent again with the outcome.
        const relisted = yield* manager.listUpdates().pipe(
          Stream.takeUntil((update) => update.type === "caught_up"),
          Stream.filter((update) => update.type === "session"),
          Stream.runCollect
        )
        const [again] = relisted
        assert(again?.type === "session")
        assert.deepStrictEqual(again.session.workstreamStart, attached)
        assert.isAbove(again.revision, listed.revision)

        const agent = yield* driver.nextSession
        assert.deepStrictEqual((yield* agent.nextTurn).prompt, prompt)
        const duplicate = yield* manager.prompt(committed.id, text("Different"), "creation")
        assert.strictEqual(duplicate.messageId, first.messageId)
        agent.emit(ended)
        yield* logged(committed.id, "idle: end_turn")
        yield* quiet
        assert.lengthOf(agent.turns, 1)
      }).pipe(Effect.provide(managerAt(dataDir, Effect.void, coordinator)))
    }).pipe(Effect.provide(NodeServices.layer))
)

test.effect("keeps a failed attachment and recovers a waiting first prompt across restart", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const { input: acceptedInput, session: acceptedSession } = yield* Effect.gen(function* () {
      const driver = yield* FakeDriver
      const manager = yield* SessionManager
      const project = yield* seedProject()
      driver.failOpen = new AgentError({ agent: "claude", message: "Try later" })
      const input = {
        projectId: project.id,
        agent: "claude",
        firstPrompt: {
          prompt: text("  Fix it  \nDetails"),
          idempotencyKey: "restart",
          workstream: { type: "new" }
        }
      } as const
      const session = yield* manager.create(input)
      assert.strictEqual(session.title, "Fix it")
      assert.deepStrictEqual(session.workstream, { type: "failed", reason: "challenge" })
      yield* logged(session.id, "error: Claude could not start")
      return { input, session }
    }).pipe(Effect.provide(managerAt(dataDir)))

    const unexpected = fakeCoordinator(() => Effect.die("A retried creation attempted to attach"))
    yield* Effect.gen(function* () {
      const driver = yield* FakeDriver
      const manager = yield* SessionManager
      const agent = yield* driver.nextSession
      assert.deepStrictEqual((yield* agent.nextTurn).prompt, acceptedInput.firstPrompt.prompt)
      const repeated = yield* manager.create(acceptedInput)
      assert.strictEqual(repeated.id, acceptedSession.id)
      assert.deepStrictEqual(repeated.workstream, acceptedSession.workstream)
      assert.lengthOf(yield* manager.list(), 1)
      agent.emit(ended)
      yield* logged(acceptedSession.id, "idle: end_turn")
      yield* quiet
      assert.lengthOf(agent.turns, 1)
    }).pipe(Effect.provide(managerAt(dataDir, Effect.void, unexpected)))
  }).pipe(Effect.provide(NodeServices.layer))
)

layer(TestManager, { buildPerTest: true })("SessionManager", (it) => {
  it.effect("trims a title again after truncating the first non-blank text line", () =>
    Effect.gen(function* () {
      const session = yield* newSession({
        firstPrompt: {
          prompt: [
            { type: "text", text: "\n  \t" },
            { type: "text", text: ` ${"a".repeat(199)} continued\nDetails` }
          ],
          idempotencyKey: "trimmed"
        }
      })
      assert.strictEqual(session.title, "a".repeat(199))
    })
  )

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

  it.effect("rolls back the session and worktree if the first prompt cannot be queued", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const checkouts = yield* FakeCheckouts
      const project = yield* seedProject()
      const create = manager.create({
        projectId: project.id,
        agent: "claude",
        firstPrompt: { prompt: text("First"), idempotencyKey: "retry" }
      })
      yield* refuse("INSERT ON prompts")
      assert.strictEqual((yield* Effect.flip(create))._tag, "StoreError")
      assert.lengthOf(yield* manager.list(), 0)
      assert.strictEqual(checkouts.worktrees.size, 0)
      yield* allow
      const session = yield* create
      assert.strictEqual(session.headCursor, 1)
      assert.isUndefined(session.workstream)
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
        Effect.flip(manager.rename(id, "Name")),
        Effect.flip(manager.setConfig(id, "mode", "plan")),
        Effect.flip(manager.readUpdates(id, { limit: 1 })),
        Effect.flip(manager.listPendingPermissions(id)),
        Effect.flip(manager.removeWorktree(id))
      ]) {
        assert.strictEqual((yield* attempt)._tag, "SessionNotFound")
      }
    })
  )

  // ── Modes and models ──────────────────────────────────────────────────────

  it.effect("offers the driver's modes, and the models that the agent itself lists", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver

      const options = yield* manager.agentOptions("claude")
      assert.deepStrictEqual(options, {
        modes: driver.modes,
        models: [{ id: "fake-large", name: "Large", isDefault: true }],
        modelsFrom: "agent"
      })
      // A client has to be able to say which modes loosen permissions.
      assert.deepStrictEqual(
        options.modes.filter(({ loosens }) => loosens).map(({ id }) => id),
        ["auto"]
      )
      assert.strictEqual((yield* Effect.flip(manager.agentOptions("codex")))._tag, "AgentError")
    })
  )

  it.effect("asks the agent for its models once in a while, not for every caller", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const release = yield* Deferred.make<void>()
      driver.holdListModels = Deferred.await(release)

      // Several clients at once, as when a window opens.
      const asked = yield* Effect.forEach(Array.from({ length: 3 }), () =>
        manager.agentOptions("claude").pipe(Effect.forkChild({ startImmediately: true }))
      )
      yield* quiet
      assert.strictEqual(driver.modelLists, 1)
      yield* Deferred.succeed(release, undefined)
      for (const fiber of asked) {
        assert.strictEqual((yield* Fiber.join(fiber)).modelsFrom, "agent")
      }
      assert.strictEqual(driver.modelLists, 1)

      // What it lists can change, with a new login or a new version.
      driver.models = [{ id: "fake-small", name: "Small" }]
      yield* TestClock.adjust(Duration.subtract(modelsKeptFor, Duration.seconds(1)))
      assert.strictEqual((yield* manager.agentOptions("claude")).models[0]?.id, "fake-large")
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual((yield* manager.agentOptions("claude")).models, driver.models)
      assert.strictEqual(driver.modelLists, 2)
    })
  )

  it.effect("checks an agent's status once for callers at once, and keeps it briefly", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const release = yield* Deferred.make<void>()
      driver.holdStatus = Deferred.await(release)

      const asked = yield* Effect.forEach(Array.from({ length: 3 }), () =>
        manager.agentStatus("claude").pipe(Effect.forkChild({ startImmediately: true }))
      )
      yield* quiet
      assert.strictEqual(driver.statusChecks, 1)
      yield* Deferred.succeed(release, undefined)
      for (const fiber of asked) assert.isTrue((yield* Fiber.join(fiber)).loggedIn)
      assert.strictEqual(driver.statusChecks, 1)
      delete driver.holdStatus

      // A login shows once the kept answer runs out.
      driver.agentStatus = { ...driver.agentStatus, loggedIn: false }
      yield* TestClock.adjust(Duration.subtract(statusKeptFor, Duration.seconds(1)))
      assert.isTrue((yield* manager.agentStatus("claude")).loggedIn)
      yield* TestClock.adjust("1 second")
      assert.isFalse((yield* manager.agentStatus("claude")).loggedIn)
      assert.strictEqual(driver.statusChecks, 2)
    })
  )

  it.effect("keeps answers for a time that a correction of the wall clock does not move", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      // A wall clock set back as fast as time passes: it stands still.
      const clock = yield* Clock.Clock
      const stopped: Clock.Clock = {
        ...clock,
        currentTimeMillisUnsafe: () => 0,
        currentTimeMillis: Effect.succeed(0),
        currentTimeNanosUnsafe: () => 0n,
        currentTimeNanos: Effect.succeed(0n)
      }
      const ask = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.provideService(effect, Clock.Clock, stopped)
      yield* ask(manager.agentStatus("claude"))
      yield* ask(manager.agentOptions("claude"))
      driver.agentStatus = { ...driver.agentStatus, loggedIn: false }
      driver.models = [{ id: "fake-small", name: "Small" }]
      yield* TestClock.adjust(modelsKeptFor)
      assert.isFalse((yield* ask(manager.agentStatus("claude"))).loggedIn)
      assert.deepStrictEqual((yield* ask(manager.agentOptions("claude"))).models, driver.models)
    })
  )

  it.effect("keeps no failed status check, and creating a session checks afresh", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const project = yield* seedProject()

      driver.failStatus = new AgentError({ agent: "claude", message: "Could not check." })
      assert.strictEqual((yield* Effect.flip(manager.agentStatus("claude")))._tag, "AgentError")
      assert.isTrue((yield* manager.agentStatus("claude")).loggedIn)
      assert.strictEqual(driver.statusChecks, 2)

      // Kept, but a new session does not trust it, and refreshes it. The
      // logged-out answer is not kept: the next read asks again.
      driver.agentStatus = { ...driver.agentStatus, loggedIn: false }
      const refused = yield* Effect.flip(manager.create({ projectId: project.id, agent: "claude" }))
      assert.strictEqual(refused._tag, "AgentNotLoggedIn")
      assert.strictEqual(driver.statusChecks, 3)
      assert.isFalse((yield* manager.agentStatus("claude")).loggedIn)
      assert.strictEqual(driver.statusChecks, 4)
    })
  )

  it.effect("keeps no status that says the agent cannot start: the engineer may be fixing it", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const found = { found: true, path: "/bin/claude", requiredVersion: "2.1.326" } as const
      for (const status of [
        { found: false, requiredVersion: "2.1.326", loggedIn: false },
        { ...found, version: "2.1.99", loggedIn: true },
        { ...found, version: "2.1.326", loggedIn: false }
      ] as const) {
        driver.agentStatus = status
        const before = driver.statusChecks
        assert.deepStrictEqual(yield* manager.agentStatus("claude"), status)
        assert.deepStrictEqual(yield* manager.agentStatus("claude"), status)
        assert.strictEqual(driver.statusChecks, before + 2)
      }
      // Fixed: the next check says so, and that answer is kept.
      driver.agentStatus = { ...found, version: "2.1.326", loggedIn: true }
      const before = driver.statusChecks
      assert.isTrue((yield* manager.agentStatus("claude")).loggedIn)
      assert.isTrue((yield* manager.agentStatus("claude")).loggedIn)
      assert.strictEqual(driver.statusChecks, before + 1)
    })
  )

  it.effect("keeps the fresh status of a new session over a check that was already running", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const project = yield* seedProject()
      const release = yield* Deferred.make<void>()
      const found = {
        found: true,
        path: "/bin/claude",
        version: "1.0.0",
        requiredVersion: "1.0.0"
      } as const

      // A check starts before the engineer logs in, and takes a while.
      driver.agentStatus = { ...found, loggedIn: false }
      driver.holdStatus = Deferred.await(release)
      const status = yield* manager
        .agentStatus("claude")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* quiet
      delete driver.holdStatus
      driver.agentStatus = { ...found, loggedIn: true }

      // Creating a session checks afresh, after the check that runs.
      const create = yield* manager
        .create({ projectId: project.id, agent: "claude" })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* quiet
      assert.strictEqual(driver.statusChecks, 1, "creation must wait for the running check")
      yield* Deferred.succeed(release, undefined)
      assert.isFalse((yield* Fiber.join(status)).loggedIn)
      yield* Fiber.join(create)
      assert.strictEqual(driver.statusChecks, 2)
      // What is kept is the fresh answer, not the older one.
      assert.isTrue((yield* manager.agentStatus("claude")).loggedIn)
      assert.strictEqual(driver.statusChecks, 2)
    })
  )

  it.effect("compares CLI versions by SemVer, as the drivers and the desktop app do", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const project = yield* seedProject()
      const create = manager.create({ projectId: project.id, agent: "claude" })
      const found = (version: string, requiredVersion: string) => {
        driver.agentStatus = {
          found: true,
          path: "/bin/claude",
          version,
          requiredVersion,
          loggedIn: true
        }
      }

      found("0.10.0", "0.9.0")
      yield* create
      found("0.9.0", "0.10.0")
      assert.strictEqual((yield* Effect.flip(create))._tag, "AgentCliTooOld")
      found("0.10.0-preview.1", "0.10.0")
      assert.strictEqual((yield* Effect.flip(create))._tag, "AgentCliTooOld")
    })
  )

  it.effect("starts one listing for callers that arrive in the same breath", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const release = yield* Deferred.make<void>()
      driver.holdListModels = Deferred.await(release)

      // Each gets as far as it can between any two steps of the others.
      const asked = yield* interleaved(
        Array.from({ length: 3 }, () => manager.agentOptions("claude"))
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* quiet
      yield* quiet
      assert.strictEqual(driver.modelLists, 1)
      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(
        (yield* Fiber.join(asked)).map(({ modelsFrom }) => modelsFrom),
        ["agent", "agent", "agent"]
      )
      assert.strictEqual(driver.modelLists, 1)
    })
  )

  it.effect("keeps a fallback from when the agent gave up, not from when it was asked", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      // Longer than a fallback is kept for.
      driver.holdListModels = Effect.never
      const ask = manager.agentOptions("claude").pipe(Effect.forkChild({ startImmediately: true }))
      const first = yield* ask
      const queued = yield* ask
      yield* TestClock.adjust("1 minute")
      yield* quiet

      // The one that waited behind it does not wait for the agent once more.
      assert.strictEqual(first.pollUnsafe() !== undefined, true)
      assert.strictEqual(queued.pollUnsafe() !== undefined, true)
      assert.strictEqual((yield* Fiber.join(queued)).modelsFrom, "fallback")
      // Nor does one that comes right after.
      const next = yield* ask
      yield* quiet
      assert.strictEqual(next.pollUnsafe() !== undefined, true)
      assert.strictEqual(driver.modelLists, 1)

      yield* TestClock.adjust(fallbackKeptFor)
      const later = yield* ask
      yield* quiet
      assert.strictEqual(driver.modelLists, 2)
      yield* Fiber.interrupt(later)
    })
  )

  it.effect("falls back on names the agent always takes when it cannot be asked", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const fallback = {
        modes: driver.modes,
        models: driver.fallbackModels,
        modelsFrom: "fallback"
      }

      driver.failListModels = new AgentError({ agent: "claude", message: "not installed" })
      assert.deepStrictEqual(yield* manager.agentOptions("claude"), fallback)
      // Not asked again at once, and soon enough to notice that it is back.
      assert.deepStrictEqual(yield* manager.agentOptions("claude"), fallback)
      assert.strictEqual(driver.modelLists, 1)
      yield* TestClock.adjust(fallbackKeptFor)
      assert.strictEqual((yield* manager.agentOptions("claude")).modelsFrom, "agent")

      // An agent that never answers does not keep the caller for ever.
      yield* TestClock.adjust(modelsKeptFor)
      driver.holdListModels = Effect.never
      const stuck = yield* manager
        .agentOptions("claude")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(stuck), fallback)
    })
  )

  // ── The default mode ──────────────────────────────────────────────────────

  it.effect("creates a session in the engineer's default mode, unless it is given one", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const project = yield* seedProject()
      const create = (mode?: string) =>
        manager
          .create({
            projectId: project.id,
            agent: "claude",
            ...(mode === undefined ? {} : { mode })
          })
          .pipe(Effect.map(({ config }) => config.mode))
      const standard = { mode: "default", standardMode: "default" }

      assert.deepStrictEqual(yield* manager.agentDefaults("claude"), standard)
      assert.strictEqual(yield* create(), "default")

      // A mode that loosens permissions is the engineer's to choose (0019).
      assert.deepStrictEqual(yield* manager.setAgentDefaultMode("claude", "auto"), {
        ...standard,
        mode: "auto"
      })
      assert.deepStrictEqual(yield* manager.agentDefaults("claude"), { ...standard, mode: "auto" })
      assert.strictEqual(yield* create(), "auto")
      assert.strictEqual(yield* create("plan"), "plan")

      // Back to the agent's own, by choosing that.
      yield* manager.setAgentDefaultMode("claude", "default")
      assert.strictEqual(yield* create(), "default")
    })
  )

  it.effect(
    "takes only a mode of the driver's as the default, and leaves sessions as they are",
    () =>
      Effect.gen(function* () {
        const manager = yield* SessionManager
        const driver = yield* FakeDriver
        const session = yield* newSession()

        driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "yolo" })
        const refused = yield* Effect.flip(manager.setAgentDefaultMode("claude", "yolo"))
        assert.strictEqual(refused._tag, "InvalidConfigOption")
        assert.strictEqual((yield* manager.agentDefaults("claude")).mode, "default")

        for (const attempt of [
          manager.agentDefaults("codex"),
          manager.setAgentDefaultMode("codex", "auto")
        ]) {
          assert.strictEqual((yield* Effect.flip(attempt))._tag, "AgentError")
        }

        yield* manager.setAgentDefaultMode("claude", "plan")
        assert.deepStrictEqual(yield* manager.get(session.id), session)

        // Two clients at once: each is told what it chose itself.
        const modes = ["auto", "default", "plan"]
        const chosen = yield* interleaved(
          modes.map((mode) => manager.setAgentDefaultMode("claude", mode))
        )
        assert.deepStrictEqual(
          chosen.map(({ mode }) => mode),
          modes
        )
        yield* manager.setAgentDefaultMode("claude", "plan")

        yield* refuse("INSERT ON agent_defaults")
        const failed = yield* Effect.flip(manager.setAgentDefaultMode("claude", "auto"))
        assert.strictEqual(failed._tag, "StoreError")
        assert.strictEqual((yield* manager.agentDefaults("claude")).mode, "plan")
      })
  )

  it.effect("uses the driver's own mode when it no longer offers the one that was chosen", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const defaults = yield* AgentDefaultsStore
      // As a driver of an earlier version took it.
      yield* defaults.setMode("claude", "a mode of last year")

      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "old" })
      assert.strictEqual((yield* manager.agentDefaults("claude")).mode, "default")
      driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "old" })
      assert.strictEqual((yield* newSession()).config.mode, "default")

      // A database that cannot say fails the call, and creates nothing.
      const sql = yield* SqlClient.SqlClient
      yield* sql`ALTER TABLE agent_defaults RENAME TO gone`
      assert.strictEqual((yield* Effect.flip(manager.agentDefaults("claude")))._tag, "StoreError")
      assert.strictEqual((yield* Effect.flip(newSession()))._tag, "StoreError")
      assert.strictEqual((yield* manager.list()).length, 1)
    })
  )

  it.effect("warns once of a default mode the driver no longer offers, not on every read", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const defaults = yield* AgentDefaultsStore
      const warnings: Array<string> = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message))
      })
      const stale = () => {
        driver.failValidateConfig = new InvalidConfigOption({ configId: "mode", value: "old" })
      }
      yield* Effect.gen(function* () {
        yield* defaults.setMode("claude", "a mode of last year")
        for (let read = 0; read < 3; read++) {
          stale()
          assert.strictEqual((yield* manager.agentDefaults("claude")).mode, "default")
        }
        stale()
        assert.strictEqual((yield* newSession()).config.mode, "default")
        assert.strictEqual(warnings.length, 1)
        assert.include(warnings[0], "a mode of last year")

        // Another stale choice is news again.
        yield* defaults.setMode("claude", "a mode of the year before")
        stale()
        yield* manager.agentDefaults("claude")
        assert.strictEqual(warnings.length, 2)
      }).pipe(Effect.provide(Logger.layer([logger])))
    })
  )

  // ── The list of sessions ──────────────────────────────────────────────────

  it.effect("shows a list of sessions what each is doing, in one stream", () =>
    Effect.gen(function* () {
      const manager = yield* SessionManager
      const first = yield* newSession({ title: "First" })
      const seen: Array<string> = []
      const caughtUp = yield* Deferred.make<void>()
      yield* manager.listUpdates().pipe(
        Stream.runForEach((update) => {
          if (update.type === "caught_up") return Deferred.succeed(caughtUp, undefined)
          if (update.type !== "session") return Effect.void
          const { title, state, pendingPermissions, closedAt, config } = update.session
          const closed = closedAt === undefined ? "" : ", closed"
          seen.push(`${title}: ${state}, ${pendingPermissions} waiting, ${config.mode}${closed}`)
          return Effect.void
        }),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Deferred.await(caughtUp)
      assert.deepStrictEqual(seen.splice(0), ["First: idle, 0 waiting, default"])

      // A session that is created while the list is watched.
      const second = yield* newSession({ title: "Second", mode: "plan" })
      yield* quiet
      assert.deepStrictEqual(seen.splice(0), ["Second: idle, 0 waiting, plan"])

      // One step at a time: changes that come together can be shown as one.
      const agent = yield* startTurn(second.id)
      yield* quiet
      assert.deepStrictEqual(seen.splice(0), ["Second: running, 0 waiting, plan"])
      agent.emit(asks("one"))
      yield* quiet
      assert.strictEqual(seen.splice(0).at(-1), "Second: requires_action, 1 waiting, plan")
      agent.emit(asks("two"))
      yield* quiet
      assert.deepStrictEqual(seen.splice(0), ["Second: requires_action, 2 waiting, plan"])

      const [request] = yield* manager.listPendingPermissions(second.id)
      assert.isDefined(request)
      yield* manager.answerPermission(request.id, { outcome: "selected", optionId: "yes" })
      yield* quiet
      assert.deepStrictEqual(seen.splice(0), ["Second: requires_action, 1 waiting, plan"])
      yield* manager.rename(first.id, "First, renamed")
      yield* quiet
      assert.deepStrictEqual(seen.splice(0), ["First, renamed: idle, 0 waiting, default"])
      agent.emit(ended)
      yield* quiet
      assert.strictEqual(seen.splice(0).at(-1), "Second: idle, 0 waiting, plan")

      yield* manager.setConfig(second.id, "mode", "auto")
      yield* quiet
      yield* manager.close(first.id)
      yield* quiet
      assert.deepStrictEqual(seen, [
        "Second: idle, 0 waiting, auto",
        "First, renamed: idle, 0 waiting, default, closed"
      ])
    })
  )
})
