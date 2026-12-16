import { assert, describe, it } from "@effect/vitest"
import { NodeServices } from "@effect/platform-node"
import { layerWebSocketProtocol } from "@kunkodo/client"
import {
  AbsolutePath,
  AgentKind,
  DisplayName,
  PermissionOutcome,
  PermissionRequest,
  PermissionRequestId,
  Project,
  ProjectId,
  Prompt,
  Session,
  SessionId,
  UserMessageId
} from "@kunkodo/protocol"
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Schema, Stream } from "effect"
import { Rpc, RpcClient, RpcGroup } from "effect/rpc"
import { connect as connectTo } from "node:net"
import { networkInterfaces } from "node:os"
import { FakeDriver } from "./test/FakeDriver.ts"
import { Git } from "./Git.ts"
import { seedRepository, writeFile } from "./test/TestGit.ts"
import { asks, brief, ended, says, text } from "./test/TestManager.ts"
import { connect, serverAddress, serverAt, statusOf } from "./test/TestServer.ts"
import { tempDataDir } from "./test/TestStores.ts"

type Client = Effect.Success<ReturnType<typeof connect>>

/** Runs a test against a server of its own. Real sockets and git need real time. */
const serverTest = <E>(
  name: string,
  test: Effect.Effect<
    void,
    E,
    Effect.Services<ReturnType<typeof statusOf>> | FakeDriver | Git | NodeServices.NodeServices
  >,
  allowedOrigins: ReadonlyArray<string> = []
) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      yield* test.pipe(Effect.provide(serverAt(dataDir, { allowedOrigins })))
    }).pipe(Effect.provide(NodeServices.layer))
  )

/** Follows a session from a cursor to a line of its log, with each cursor. */
const follow = (client: Client, sessionId: SessionId, afterCursor: number, until: string) =>
  client.SessionUpdates({ sessionId, afterCursor }).pipe(
    Stream.map(({ cursor, update }) => `${cursor} ${brief(update)}`),
    Stream.takeUntil((line) => line.endsWith(` ${until}`)),
    Stream.runCollect
  )

const foreignHosts = (port: number) => [
  `evil.example:${port}`,
  "evil.example",
  // Right name, wrong port, and the other way round.
  "127.0.0.1",
  `127.0.0.1:${port + 1}`,
  `localhost.evil.example:${port}`,
  `0.0.0.0:${port}`
]
const foreignOrigins = (port: number) => [
  "https://evil.example",
  "null",
  "file://",
  "",
  // Another server on this machine.
  "http://localhost:3000",
  "http://127.0.0.1",
  `https://localhost:${port}`,
  `http://localhost:${port}.evil.example`,
  `http://evil.example:${port}`,
  `http://localhost:${port}, https://evil.example`
]

describe("who may connect", () => {
  serverTest(
    "lets in clients that are not a web page, by either name of this machine",
    Effect.gen(function* () {
      for (const host of ["127.0.0.1", "localhost"]) {
        const client = yield* connect(host)
        assert.strictEqual((yield* client.Health()).status, "ok", host)
      }
    }).pipe(Effect.scoped)
  )

  serverTest(
    "lets in its own pages",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
        const origin = `http://${host}`
        assert.strictEqual(yield* statusOf({ headers: { host, origin } }), 101, origin)
      }
      // Another program can serve `localhost` on IPv6, at the same port.
      const [host, origin] = [`127.0.0.1:${port}`, `http://localhost:${port}`]
      assert.strictEqual(yield* statusOf({ headers: { host, origin } }), 403)
    })
  )

  serverTest(
    "refuses a request that names no host",
    Effect.gen(function* () {
      assert.strictEqual(yield* statusOf({ setHost: false }), 403)
      // Node refuses a plain request without one by itself.
      assert.strictEqual(yield* statusOf({ setHost: false, webSocket: false }), 400)
    })
  )

  serverTest(
    "refuses every other origin, null included",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      for (const origin of foreignOrigins(port)) {
        assert.strictEqual(yield* statusOf({ headers: { origin } }), 403, origin)
      }
    })
  )

  serverTest(
    "refuses a foreign host, even with the origin to match",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      for (const host of foreignHosts(port)) {
        assert.strictEqual(yield* statusOf({ headers: { host } }), 403, host)
        const origin = `http://${host}`
        assert.strictEqual(yield* statusOf({ headers: { host, origin } }), 403, host)
      }
    })
  )

  serverTest(
    "guards every route, not only the WebSocket",
    Effect.gen(function* () {
      for (const path of ["/", "/rpc", "/anything"]) {
        for (const headers of [{ host: "evil.example" }, { origin: "https://evil.example" }]) {
          assert.strictEqual(yield* statusOf({ path, headers, webSocket: false }), 403, path)
        }
      }
      assert.strictEqual(yield* statusOf({ path: "/nothing", webSocket: false }), 404)
    })
  )

  serverTest(
    "lets no other site put its pages in a frame",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const response = yield* Effect.tryPromise(() => fetch(`http://127.0.0.1:${port}/nothing`))
      const policy = response.headers.get("content-security-policy")
      assert.strictEqual(policy, "frame-ancestors 'none'")
    })
  )

  serverTest(
    "closes a connection that sends too large a message, and only that one",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const other = yield* connect()
      const code = yield* Effect.tryPromise(
        () =>
          new Promise<number>((resolve) => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/rpc`)
            socket.addEventListener("open", () => socket.send("x".repeat(17 * 1024 * 1024)))
            socket.addEventListener("close", (event) => resolve(event.code))
          })
      )
      assert.strictEqual(code, 1009)
      assert.strictEqual((yield* other.Health()).status, "ok")
    }).pipe(Effect.scoped)
  )

  serverTest(
    "lets in an origin from the settings, and only that one",
    Effect.gen(function* () {
      for (const [origin, status] of [
        ["http://localhost:5173", 101],
        ["kunkodo://app", 101],
        ["http://localhost:5174", 403],
        ["kunkodo://other", 403]
      ] as const) {
        assert.strictEqual(yield* statusOf({ headers: { origin } }), status, origin)
      }
    }),
    ["http://localhost:5173", "kunkodo://app"]
  )

  serverTest(
    "listens on loopback only",
    Effect.gen(function* () {
      const { ip, port } = yield* serverAddress
      assert.strictEqual(ip, "127.0.0.1")
      // This machine's other addresses, if it has any just now.
      const others = Object.values(networkInterfaces())
        .flatMap((addresses) => addresses ?? [])
        .filter(({ family, internal }) => family === "IPv4" && !internal)
      for (const { address } of others) {
        const opened = yield* Effect.promise(
          () =>
            new Promise<boolean>((resolve) => {
              const socket = connectTo({ host: address, port, timeout: 1000 })
              const end = (result: boolean) => () => {
                socket.destroy()
                resolve(result)
              }
              socket.on("connect", end(true)).on("error", end(false)).on("timeout", end(false))
            })
        )
        assert.strictEqual(opened, false, "reachable on another address")
      }
    })
  )
})

// The calls that have changed since epic 1, as a client of that time has
// them, and the ones it needs to get there. Decision 0011: a newer Agent
// Manager never breaks an older client.
const EarlierRpcs = RpcGroup.make(
  Rpc.make("RegisterProject", {
    payload: { name: DisplayName, path: AbsolutePath },
    success: Project
  }),
  Rpc.make("CreateSession", {
    payload: { projectId: ProjectId, agent: AgentKind },
    success: Session
  }),
  Rpc.make("PromptSession", {
    payload: { sessionId: SessionId, prompt: Prompt },
    success: Schema.Struct({ messageId: UserMessageId })
  }),
  Rpc.make("ListPendingPermissionRequests", {
    payload: { sessionId: SessionId },
    success: Schema.Array(PermissionRequest)
  }),
  Rpc.make("AnswerPermissionRequest", {
    payload: { requestId: PermissionRequestId, outcome: PermissionOutcome },
    success: Schema.Void
  })
)

describe("the whole server", () => {
  serverTest(
    "serves a client from before the cursors, by the calls as it has them",
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const { port } = yield* serverAddress
      const protocol = yield* Layer.build(layerWebSocketProtocol(`ws://127.0.0.1:${port}/rpc`))
      const earlier = yield* RpcClient.make(EarlierRpcs).pipe(Effect.provide(protocol))
      const today = yield* connect()

      const project = yield* earlier.RegisterProject({ name: "p", path: yield* seedRepository })
      const session = yield* earlier.CreateSession({ projectId: project.id, agent: "claude" })
      const sessionId = session.id
      // It is told what it knows of, and what is new to it does it no harm.
      const sent = yield* earlier.PromptSession({ sessionId, prompt: text("hello") })
      assert.deepStrictEqual(Object.keys(sent), ["messageId"])
      const agent = yield* driver.nextSession
      assert.strictEqual((yield* agent.nextTurn).messageId, sent.messageId)

      const answers: PermissionOutcome[] = []
      agent.emit(asks("touch", answers))
      yield* follow(today, sessionId, 0, "requires_action")
      const [request] = yield* earlier.ListPendingPermissionRequests({ sessionId })
      assert.isDefined(request)
      const outcome = { outcome: "selected", optionId: "yes" } as const
      assert.isUndefined(yield* earlier.AnswerPermissionRequest({ requestId: request.id, outcome }))
      assert.deepStrictEqual(answers, [outcome])

      // Today's client gets the cursors for the same two things.
      const again = yield* today.PromptSession({ sessionId, prompt: text("more") })
      assert.deepStrictEqual(yield* follow(today, sessionId, again.cursor - 1, "user: more"), [
        `${again.cursor} user: more`
      ])
      agent.emit(asks("push", answers))
      const asked = yield* follow(today, sessionId, again.cursor, "requires_action")
      const [pending] = yield* today.ListPendingPermissionRequests({ sessionId })
      assert.isDefined(pending)
      const resolved = yield* today.ResolvePermissionRequest({ requestId: pending.id, outcome })
      assert.strictEqual(resolved.cursor, again.cursor + asked.length + 1)
      assert.deepStrictEqual(
        yield* follow(today, sessionId, resolved.cursor - 1, "answered: yes"),
        [`${resolved.cursor} answered: yes`]
      )
    }).pipe(Effect.scoped)
  )

  serverTest(
    "shows one client the list of sessions while another works in them",
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const client = yield* connect()
      const watcher = yield* connect("localhost")
      const project = yield* client.RegisterProject({ name: "p", path: yield* seedRepository })
      const create = (title: string) =>
        client.CreateSession({ projectId: project.id, agent: "claude", title })
      const first = yield* create("First")

      // Everything the watcher is sent, until the second session is closed.
      const caughtUp = yield* Deferred.make<{ storeId: string; revision: number }>()
      // Several changes to a session can come as one. The watcher is sure to
      // see a step only if the next one waits until it has.
      const created = yield* Deferred.make<void>()
      const asked = yield* Deferred.make<void>()
      const steps = new Map([
        ["Second: idle, 0", created],
        ["Second: requires_action, 1", asked]
      ])
      const watching = yield* watcher.SessionListUpdates({}).pipe(
        Stream.tap((update) =>
          update.type === "caught_up" ? Deferred.succeed(caughtUp, update.cursor) : Effect.void
        ),
        Stream.map((update) => {
          if (update.type !== "session") return update.type
          const { title, state, pendingPermissions, closedAt } = update.session
          const closed = closedAt === undefined ? "" : ", closed"
          return `${title}: ${state}, ${pendingPermissions}${closed}`
        }),
        Stream.tap((line) => {
          const step = steps.get(line)
          return step === undefined ? Effect.void : Deferred.succeed(step, undefined)
        }),
        Stream.takeUntil((line) => line === "Second: idle, 0, closed"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true })
      )
      const cursor = yield* Deferred.await(caughtUp)

      const second = yield* create("Second")
      yield* Deferred.await(created)
      yield* client.PromptSession({ sessionId: second.id, prompt: text("go") })
      const agent = yield* driver.nextSession
      yield* agent.nextTurn
      agent.emit(asks("touch"))
      yield* Deferred.await(asked)
      yield* client.RenameSession({ sessionId: first.id, title: "First, renamed" })
      yield* client.CloseSession({ sessionId: second.id })

      const lines = yield* Fiber.join(watching)
      assert.deepStrictEqual(lines.slice(0, 3), ["First: idle, 0", "caught_up", "Second: idle, 0"])
      assert.include(lines, "First, renamed: idle, 0")
      assert.strictEqual(lines.at(-1), "Second: idle, 0, closed")

      // A client that comes back with its cursor gets each of them once.
      const since = yield* client.SessionListUpdates({ after: cursor }).pipe(
        Stream.takeUntil((update) => update.type === "caught_up"),
        Stream.runCollect
      )
      assert.deepStrictEqual(
        since.map((update) =>
          update.type === "session" ? update.session.title : `${update.type}`
        ),
        ["First, renamed", "Second", "caught_up"]
      )
    }).pipe(Effect.scoped)
  )

  serverTest(
    "takes a session from its project to the removal of its worktree",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const driver = yield* FakeDriver
      const path = yield* seedRepository

      // The first connection: it goes away in the middle of the turn.
      const answers: PermissionOutcome[] = []
      const first = yield* Effect.gen(function* () {
        const client = yield* connect()
        const project = yield* client.RegisterProject({ name: "project", path })
        const session = yield* client.CreateSession({ projectId: project.id, agent: "claude" })
        assert(session.checkout.type === "worktree")
        assert.strictEqual(yield* fs.exists(`${session.checkout.path}/README.md`), true)
        assert.strictEqual(
          yield* git.run(session.checkout.path, ["symbolic-ref", "--short", "HEAD"]),
          `kunkodo/${session.id}\n`
        )

        const watching = yield* follow(client, session.id, 0, "requires_action").pipe(
          Effect.forkChild
        )
        yield* client.PromptSession({ sessionId: session.id, prompt: text("hello") })
        const agent = yield* driver.nextSession
        yield* agent.nextTurn
        assert.strictEqual(agent.options.cwd, session.checkout.path)
        agent.emit(says("one"))
        agent.emit(says("two"))
        agent.emit(asks("touch", answers))
        assert.deepStrictEqual(yield* Fiber.join(watching), [
          "1 user: hello",
          "2 running",
          "3 agent: one",
          "4 agent: two",
          "5 asked: Run touch?",
          "6 requires_action"
        ])
        return { session, project, agent }
      }).pipe(Effect.scoped)
      const { session, project, agent } = first
      const sessionId = session.id
      // The turn goes on without anyone watching.
      agent.emit(says("three"))

      yield* Effect.gen(function* () {
        const client = yield* connect("localhost")
        const [request] = yield* client.ListPendingPermissionRequests({ sessionId })
        assert.isDefined(request)
        yield* client.AnswerPermissionRequest({
          requestId: request.id,
          outcome: { outcome: "selected", optionId: "yes" }
        })
        assert.deepStrictEqual(answers, [{ outcome: "selected", optionId: "yes" }])
        // From where the first connection was cut: nothing twice, nothing lost.
        assert.deepStrictEqual(yield* follow(client, sessionId, 4, "running"), [
          "5 asked: Run touch?",
          "6 requires_action",
          "7 agent: three",
          "8 answered: yes",
          "9 running"
        ])

        yield* client.CancelSession({ sessionId })
        assert.deepStrictEqual(yield* follow(client, sessionId, 9, "idle: cancelled"), [
          "10 idle: cancelled"
        ])

        yield* client.CloseSession({ sessionId })
        assert.strictEqual(agent.closed, true)
        const work = yield* writeFile(session.checkout.path, "work.md")
        const refused = yield* client.RemoveSessionWorktree({ sessionId }).pipe(Effect.flip)
        assert.strictEqual(refused._tag, "WorktreeHasUncommittedChanges")
        yield* fs.remove(work)
        yield* client.RemoveSessionWorktree({ sessionId })
        assert.strictEqual(yield* fs.exists(session.checkout.path), false)
        assert.strictEqual(
          yield* git.run(path, ["for-each-ref", "--format=%(refname:short)"]),
          "main\n"
        )
        yield* client.RemoveProject({ projectId: project.id })
      }).pipe(Effect.scoped)
    }).pipe(Effect.scoped)
  )

  serverTest(
    "a defect fails one call, and nothing else on its connection",
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const client = yield* connect()
      const project = yield* client.RegisterProject({ name: "p", path: yield* seedRepository })
      const { id: sessionId } = yield* client.CreateSession({
        projectId: project.id,
        agent: "claude"
      })
      const started = yield* Deferred.make<void>()
      const watching = yield* client.SessionUpdates({ sessionId }).pipe(
        Stream.tap(() => Deferred.succeed(started, undefined)),
        Stream.map(({ update }) => brief(update)),
        Stream.takeUntil((line) => line === "idle: end_turn"),
        Stream.runCollect,
        Effect.forkChild
      )
      yield* client.PromptSession({ sessionId, prompt: text("go") })
      yield* Deferred.await(started)

      const { agentStatus } = driver
      Object.defineProperty(driver, "agentStatus", {
        configurable: true,
        get() {
          throw new Error("secret")
        }
      })
      const exit = yield* client.GetAgentStatus({ agent: "claude" }).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.strictEqual(Cause.hasDies(exit.cause), true)
      assert.notMatch(Cause.pretty(exit.cause), /secret/)
      Object.defineProperty(driver, "agentStatus", { value: agentStatus })

      const agent = yield* driver.nextSession
      yield* agent.nextTurn
      agent.emit(ended)
      assert.deepStrictEqual(yield* Fiber.join(watching), ["user: go", "running", "idle: end_turn"])
    }).pipe(Effect.scoped)
  )

  it.live("does not touch the data of a server that is already running", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const { port } = yield* serverAddress
        const client = yield* connect()
        const project = yield* client.RegisterProject({ name: "p", path: yield* seedRepository })
        const { id: sessionId } = yield* client.CreateSession({
          projectId: project.id,
          agent: "claude"
        })
        yield* client.PromptSession({ sessionId, prompt: text("go") })
        yield* (yield* driver.nextSession).nextTurn

        // `local`: a server of its own, with nothing shared with the first.
        const error = yield* Effect.void.pipe(
          Effect.provide(serverAt(dataDir, { port }), { local: true }),
          Effect.flip
        )
        assert.strictEqual(error._tag, "ServeError")
        // A server that starts ends the turns it finds running.
        assert.strictEqual((yield* client.GetSession({ sessionId })).state, "running")
      }).pipe(Effect.scoped, Effect.provide(serverAt(dataDir)))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.live(
    "does not start on the data of one that runs on another port",
    () =>
      Effect.gen(function* () {
        const dataDir = yield* tempDataDir
        yield* Effect.gen(function* () {
          const driver = yield* FakeDriver
          const client = yield* connect()
          const project = yield* client.RegisterProject({ name: "p", path: yield* seedRepository })
          const { id: sessionId } = yield* client.CreateSession({
            projectId: project.id,
            agent: "claude"
          })
          yield* client.PromptSession({ sessionId, prompt: text("go") })
          yield* (yield* driver.nextSession).nextTurn

          const error = yield* Effect.void.pipe(
            Effect.provide(serverAt(dataDir), { local: true }),
            Effect.flip
          )
          assert.strictEqual(error._tag, "DataDirectoryInUse")
          assert.strictEqual((yield* client.GetSession({ sessionId })).state, "running")
        }).pipe(Effect.scoped, Effect.provide(serverAt(dataDir)))
      }).pipe(Effect.provide(NodeServices.layer)),
    20000
  )

  it.live("carries on after a restart on the same data directory", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const stopped = yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const client = yield* connect()
        const project = yield* client.RegisterProject({ name: "p", path: yield* seedRepository })
        const session = yield* client.CreateSession({ projectId: project.id, agent: "claude" })
        yield* client.PromptSession({ sessionId: session.id, prompt: text("first") })
        const agent = yield* driver.nextSession
        yield* agent.nextTurn
        agent.emit({ type: "native_session_id", nativeSessionId: "native" })
        agent.emit(says("half"))
        yield* follow(client, session.id, 0, "agent: half")
        // Waits behind the running turn.
        yield* client.PromptSession({ sessionId: session.id, prompt: text("second") })
        return { project, session, agent }
        // In the test's scope: the repository outlives this server, and the
        // client is still connected when it stops.
      }).pipe(Effect.provide(serverAt(dataDir)))
      assert.strictEqual(stopped.agent.closed, true)

      yield* Effect.gen(function* () {
        const driver = yield* FakeDriver
        const client = yield* connect()
        const sessionId = stopped.session.id
        assert.deepStrictEqual(yield* client.ListProjects({}), [stopped.project])
        // The agent is resumed for the waiting prompt, and told what happened.
        const agent = yield* driver.nextSession
        assert.strictEqual(agent.options.nativeSessionId, "native")
        const turn = yield* agent.nextTurn
        assert.deepStrictEqual(turn.prompt, text("second"))
        assert.match(turn.context ?? "", /restarted while your last turn was running/)
        agent.emit(ended)
        assert.deepStrictEqual(yield* follow(client, sessionId, 2, "idle: end_turn"), [
          "3 agent: half",
          "4 user: second",
          "5 idle: error",
          "6 running",
          "7 idle: end_turn"
        ])
        // No trace of the agent's own id in anything a client can read.
        const log = yield* client.ReadSessionUpdates({ sessionId, limit: 1000 })
        const session = yield* client.GetSession({ sessionId })
        assert.notInclude(JSON.stringify([log, session]), "native")
      }).pipe(Effect.scoped, Effect.provide(serverAt(dataDir)))
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
