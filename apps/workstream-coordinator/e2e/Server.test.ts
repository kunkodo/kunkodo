import { NodeFileSystem } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { layerWebSocketProtocol, proveAccess } from "@kunkodo/client"
import { clientTokenPath, ensureClientToken } from "@kunkodo/data-directory"
import {
  accessServiceParameter,
  challengeParameter,
  challengePath,
  ClientCoordinatorRpcs,
  desktopOrigin,
  ManagerCoordinatorRpcs,
  deriveDecisionStates,
  makeLink,
  rpcSubprotocol,
  SessionId
} from "@kunkodo/protocol"
import { Effect, Fiber, FileSystem, Layer, Option, Redacted, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient } from "effect/rpc"
import { Socket } from "effect/socket"
import { SqlClient } from "effect/sql"
import { connect } from "node:net"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import packageJson from "../package.json" with { type: "json" }
import {
  type BuiltServer,
  CryptoLive,
  enrollAdmin,
  proofFor,
  start,
  tempRoot,
  tokenOf,
  requestTo,
  urlOf
} from "./support/BuiltServer.ts"
import { openFakeJira } from "./support/FakeJiraServer.ts"
import { layerPostgres } from "../src/Postgres.ts"
import { hasTestPostgres, makePostgresDatabase, testPostgres } from "../src/test/Dialects.ts"
import { credentials } from "../src/test/FakeJira.ts"
import { endLockHolder, locksBecome } from "../src/test/PostgresLocks.ts"
import { runMigrationsThrough } from "../src/test/TestStores.ts"

// Use the same production client transport while the public CoordinatorClient
// still awaits proof support in step 6.
const rpcOn = (server: BuiltServer, path: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const url = urlOf(server, path)
      const token = yield* tokenOf(server)
      const subprotocols = proveAccess("workstream-coordinator", url, token).pipe(
        Effect.mapError(
          (cause) =>
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({ kind: "Unknown", cause })
            })
        )
      )
      return layerWebSocketProtocol(url, subprotocols)
    })
  ).pipe(Layer.provide([CryptoLive, FetchHttpClient.layer]))

const requestPage = Effect.fnUntraced(function* (
  { port }: BuiltServer,
  path: string,
  method = "GET",
  headers: Record<string, string> = {}
) {
  return yield* Effect.tryPromise(async (signal) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal, method, headers })
    return { status: response.status, headers: response.headers, body: await response.text() }
  })
})

const challenge = `${challengePath}?${challengeParameter}=${"a".repeat(43)}`

it.live("binds only the IPv4 loopback and keeps its database directory and token private", () =>
  Effect.gen(function* () {
    const root = yield* tempRoot
    const server = yield* start(root)
    assert.include(server.log(), `Listening on http://127.0.0.1:${server.port}`)
    const interfaces = Object.values(networkInterfaces()).flatMap((addresses) => addresses ?? [])
    const addresses = [
      "::1",
      ...interfaces
        .filter(({ internal, family }) => !internal && family === "IPv4")
        .map(({ address }) => address)
    ]
    for (const host of addresses) {
      const result = yield* Effect.tryPromise(
        (signal) =>
          new Promise<string>((resolve, reject) => {
            const socket = connect({ host, port: server.port, signal })
            socket.once("connect", () => {
              socket.destroy()
              resolve("connected")
            })
            socket.once("error", (error: NodeJS.ErrnoException) => {
              if (error.code === undefined) reject(error)
              else resolve(error.code)
            })
          })
      )
      assert.include(["ECONNREFUSED", "EADDRNOTAVAIL", "EAFNOSUPPORT"], result, host)
    }
    const fs = yield* FileSystem.FileSystem
    assert.strictEqual((yield* fs.stat(server.directory)).mode & 0o777, 0o700)
    assert.strictEqual((yield* fs.stat(clientTokenPath(server.directory))).mode & 0o777, 0o600)
  }).pipe(Effect.provide(NodeFileSystem.layer))
)

it.live("opens only the placeholder and challenge without a proof", () =>
  Effect.gen(function* () {
    const server = yield* start(yield* tempRoot, "https://client.example")
    const page = yield* requestPage(server, "/")
    assert.strictEqual(page.status, 200)
    assert.include(page.body, "The Kunkodo Workstream Coordinator is running")
    const policy = page.headers.get("content-security-policy")
    assert.include(policy, "default-src 'none'")
    assert.include(policy, "frame-ancestors 'none'")
    assert.strictEqual((yield* requestPage(server, challengePath)).status, 400)
    for (const origin of [desktopOrigin, "https://client.example"]) {
      const response = yield* requestPage(server, challenge, "GET", { origin })
      assert.strictEqual(response.status, 200)
      assert.strictEqual(response.headers.get("access-control-allow-origin"), origin)
      assert.strictEqual(response.headers.get("cache-control"), "no-store")
      assert.strictEqual(response.headers.get("content-security-policy"), policy)
    }
    for (const path of ["/rpc/client", "/rpc/manager", "/other", `${challengePath}/`]) {
      const response = yield* requestPage(server, path)
      assert.strictEqual(response.status, 401, path)
      assert.strictEqual(response.headers.get("content-security-policy"), policy)
    }
    for (const path of ["/", challenge]) {
      assert.strictEqual((yield* requestPage(server, path, "POST")).status, 401, path)
    }
  })
)

it.live("rejects wrong hosts and foreign or opaque origins before an upgrade", () =>
  Effect.gen(function* () {
    const server = yield* start(yield* tempRoot)
    const token = yield* tokenOf(server)
    const refusals: ReadonlyArray<Record<string, string>> = [
      { host: `foreign.example:${server.port}` },
      { host: `localhost:${server.port}` },
      { origin: "https://foreign.example" },
      { origin: "null" },
      { origin: "file://" }
    ]
    for (const headers of refusals) {
      const proof = yield* proofFor(server, token)
      assert.strictEqual((yield* requestTo(server, proof, headers)).status, 403)
      assert.strictEqual((yield* requestTo(server, undefined, headers, "/")).status, 403)
    }
    const proof = yield* proofFor(server, token)
    assert.deepStrictEqual(yield* requestTo(server, proof, { origin: desktopOrigin }), {
      status: 101,
      subprotocol: rpcSubprotocol,
      body: ""
    })
  }).pipe(Effect.provide(CryptoLive))
)

it.live("requires the Coordinator proof on both groups even if token bytes match", () =>
  Effect.gen(function* () {
    const root = yield* tempRoot
    const server = yield* start(root)
    const token = yield* tokenOf(server)
    const agentManagerToken = yield* ensureClientToken(join(root, "agent-manager"))
    assert.notStrictEqual(Redacted.value(agentManagerToken), Redacted.value(token))

    for (const path of ["/rpc/client", "/rpc/manager"]) {
      assert.strictEqual((yield* requestTo(server, [rpcSubprotocol], {}, path)).status, 401)
      const correct = yield* proofFor(server, token)
      const index = correct[1].length - 43
      const changed = correct[1][index] === "A" ? "B" : "A"
      const wrong = `${correct[1].slice(0, index)}${changed}${correct[1].slice(index + 1)}`
      assert.strictEqual((yield* requestTo(server, [rpcSubprotocol, wrong], {}, path)).status, 401)
      // A right proof cannot use the nonce consumed by the wrong one.
      assert.strictEqual((yield* requestTo(server, correct, {}, path)).status, 401)
      for (const offered of [
        yield* proofFor(server, token, "agent-manager"),
        yield* proofFor(server, agentManagerToken, "agent-manager"),
        yield* proofFor(server, token, "legacy-agent-manager")
      ]) {
        assert.strictEqual((yield* requestTo(server, offered, {}, path)).status, 401)
      }
    }

    // The service parameter identifies the client's protocol generation. It
    // does not select which service the Coordinator proves itself to be.
    const requested = `${challenge}&${accessServiceParameter}=agent-manager`
    assert.strictEqual((yield* requestPage(server, requested)).status, 200)
    const error = yield* proveAccess("agent-manager", urlOf(server), token).pipe(Effect.flip)
    assert.strictEqual(error.step, "listener")
  }).pipe(Effect.provide([CryptoLive, NodeFileSystem.layer, FetchHttpClient.layer]))
)

it.live("checks Health on both groups and stops on authenticated Shutdown", () =>
  Effect.gen(function* () {
    const server = yield* start(yield* tempRoot)
    const expected = { status: "ok" as const, version: packageJson.version }
    assert.notStrictEqual(expected.version, "0.0.0")
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ManagerCoordinatorRpcs)
      const { changeLogId, headCursor, time, memberId, workflowExportPins, ...health } =
        yield* client.Health()
      assert.deepStrictEqual(health, expected)
      assert.isDefined(changeLogId)
      assert.isDefined(memberId)
      assert.isTrue(workflowExportPins)
      // Its first member is in the log.
      assert.strictEqual(headCursor, 1)
      assert.isAtMost(Math.abs(Date.now() - (time ?? 0)), 60_000)
    }).pipe(Effect.provide(rpcOn(server, "/rpc/manager")), Effect.scoped)
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ClientCoordinatorRpcs)
      const { changeLogId, ...health } = yield* client.Health()
      assert.deepStrictEqual(health, expected)
      assert.isDefined(changeLogId)
      // Shutdown can close the connection before the answer reaches us.
      yield* Effect.result(client.Shutdown())
    }).pipe(Effect.provide(rpcOn(server, "/rpc/client")), Effect.scoped)
    assert.deepStrictEqual(yield* server.exited, { code: 0, signal: null })
    assert.include(server.log(), "A client asked the Workstream Coordinator to stop.")
  })
)

it.live("fails a second start on the database lock before recreating the token", () =>
  Effect.gen(function* () {
    const root = yield* tempRoot
    const first = yield* start(root)
    const token = yield* tokenOf(first)
    const fs = yield* FileSystem.FileSystem
    const filename = clientTokenPath(first.directory)
    yield* fs.remove(filename)
    const failure = yield* start(root).pipe(Effect.flip)
    assert.strictEqual(failure.code, 1)
    assert.include(failure.output, "DataDirectoryInUse")
    assert.include(failure.output, join(first.directory, "coordinator.sqlite"))
    assert.isFalse(yield* fs.exists(filename))
    const proof = yield* proofFor(first, token)
    assert.strictEqual((yield* requestTo(first, proof)).status, 101)
  }).pipe(Effect.provide([NodeFileSystem.layer, CryptoLive]))
)

it.live("keeps workstreams, entries and sessions, and feeds every change, across a restart", () =>
  Effect.gen(function* () {
    const root = yield* tempRoot
    const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
    const written = yield* Effect.gen(function* () {
      const server = yield* start(root)
      // A client of each group, each on its own connection.
      return yield* Effect.gen(function* () {
        const client = yield* RpcClient.make(ClientCoordinatorRpcs)
        return yield* Effect.gen(function* () {
          const manager = yield* RpcClient.make(ManagerCoordinatorRpcs)
          const { workstream } = yield* client.CreateWorkstream({
            title: "End to end",
            brief: "Through the *built* server.",
            links: [
              makeLink({ target: "https://gitea.test/team/app/pulls/7" }),
              makeLink({ target: "docs/a.md", label: "design" })
            ],
            idempotencyKey: "create"
          })
          assert.strictEqual(workstream.stage, "backlog")
          // The forge item goes no further than the client: the server reads
          // it from the target again (0026).
          assert.deepStrictEqual(workstream.links, [
            {
              kind: "pull-request",
              target: "https://gitea.test/team/app/pulls/7",
              forge: { provider: "gitea", repo: "team/app", number: 7 }
            },
            { kind: "path", target: "docs/a.md", label: "design" }
          ])
          // The live feed, from the start, while the rest is written.
          const feed = yield* client
            .Changes({})
            .pipe(Stream.take(5), Stream.runCollect, Effect.forkChild)
          const started = yield* manager.AttachStartedSession({
            sessionId,
            workstreamId: workstream.id,
            idempotencyKey: "start"
          })
          assert.strictEqual(started.workstream.stage, "active")
          const decision = yield* manager.WriteSessionEntry({
            session: { id: sessionId, turn: 1 },
            agent: "codex",
            workstreamId: workstream.id,
            entry: {
              type: "decision",
              choice: "Keep it.",
              optionsRejected: "",
              rationale: "It works.",
              authority: "own-call",
              needsReview: true,
              supersedes: [],
              links: []
            },
            idempotencyKey: "decide"
          })
          const changes = [...(yield* Fiber.join(feed))]
          assert.deepStrictEqual(
            changes.map(({ cursor, change }) => [cursor, change.type]),
            [
              [1, "member"],
              [2, "workstream"],
              [3, "session_attached"],
              [4, "workstream"],
              [5, "entry"]
            ]
          )
          return { workstreamId: workstream.id, decision: decision.entry }
        }).pipe(Effect.provide(rpcOn(server, "/rpc/manager")))
      }).pipe(Effect.provide(rpcOn(server, "/rpc/client")))
      // Killed, not stopped: what was answered is on disk.
    }).pipe(Effect.scoped)

    // A second start reads what the first wrote, and goes on from it.
    const server = yield* start(root)
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ClientCoordinatorRpcs)
      // The session follows its decision since the first run, so it is told.
      const review = yield* client.WriteEntry({
        workstreamId: written.workstreamId,
        entry: { type: "review", verdict: "dispute", targets: [written.decision.id], text: "" },
        idempotencyKey: "dispute",
        tellAgent: true
      })
      assert.strictEqual(review.cursor, 8)
      const { entries } = yield* client.ListEntries({ workstreamId: written.workstreamId })
      assert.deepStrictEqual(entries, [written.decision, review.entry])
      const statuses = deriveDecisionStates(entries)
      assert.strictEqual(statuses.get(written.decision.id)?.status, "disputed")
      const page = yield* client.ReadChanges({ afterCursor: 4, limit: 10 })
      assert.deepStrictEqual(
        page.changes.map(({ cursor, change }) => [cursor, change.type]),
        [
          [5, "entry"],
          [6, "subscription"],
          [7, "entry"],
          [8, "event"]
        ]
      )
      assert.strictEqual(page.headCursor, 8)
    }).pipe(Effect.provide(rpcOn(server, "/rpc/client")), Effect.scoped)
  })
)

/** Whether the changes keep metadata of the item at `url`. */
const metadataOf = (url: string) => (changes: ReadonlyArray<unknown>) =>
  changes.find(
    (change) =>
      (change as { type: string }).type === "forge_item" &&
      (change as { metadata: { item: { url: string } } }).metadata.item.url === url
  )

it.live(
  "polls Jira sites through loopback origins, and tells their status changes and comments",
  () =>
    Effect.gen(function* () {
      const { origin, jira } = yield* openFakeJira
      const email = "ada@example.test"
      const token = "ATATT-e2e-token"
      const ada = { accountId: "557058:ada", displayName: "Ada", accountType: "atlassian" }
      const lead = { accountId: "557058:lead", displayName: "Lead", accountType: "atlassian" }
      jira.accounts.set(credentials(email, token), ada)
      jira.assignable.add(`OPS ${lead.accountId}`)
      const toDo = { id: "1", name: "To Do", category: "new" }
      const done = { id: "3", name: "Done", category: "done" }
      const issueAt = (key: string, id: string) => ({
        id,
        key,
        summary: `Issue ${key}`,
        status: toDo,
        comments: [],
        updatedAt: Date.now(),
        history: []
      })
      jira.setIssue(issueAt("OPS-1", "10001"))
      jira.setIssue(issueAt("OPS-2", "10002"))
      const root = yield* tempRoot
      const server = yield* start(root, "", {
        KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({
          "team.atlassian.net": origin,
          "jira.example.test": origin,
          "api.atlassian.com": origin
        }),
        KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
      })
      const cloudIssue = "https://team.atlassian.net/browse/OPS-1"
      const addedIssue = "https://jira.example.test/browse/OPS-2"
      yield* Effect.gen(function* () {
        const client = yield* RpcClient.make(ClientCoordinatorRpcs)
        return yield* Effect.gen(function* () {
          const manager = yield* RpcClient.make(ManagerCoordinatorRpcs)
          const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e8aaa")
          const { workstream } = yield* client.CreateWorkstream({
            title: "Jira",
            idempotencyKey: "jira-workstream"
          })
          yield* manager.AttachStartedSession({
            sessionId,
            workstreamId: workstream.id,
            idempotencyKey: "jira-start"
          })
          const follow = (url: string, idempotencyKey: string) =>
            client.Subscribe({
              sessionId,
              target: { type: "forge_item", workstreamId: workstream.id, url },
              idempotencyKey
            })
          yield* follow(cloudIssue, "follow-cloud")
          // Not a site until its token is set.
          const refused = yield* follow(addedIssue, "follow-added-early").pipe(Effect.flip)
          assert.strictEqual(refused._tag, "ForgeItemNotRecognised")
          const cloud = yield* client.SetForgeToken({
            provider: "jira",
            host: "team.atlassian.net",
            email,
            token: Redacted.make(token)
          })
          assert.strictEqual(cloud.integration.login, "Ada")
          for (const kept of [email, token, "11111111-2222-4333-8444-555555555555"]) {
            assert.notInclude(JSON.stringify(cloud.integration), kept)
          }
          jira.state.tenantInfoFails = true
          const needed = yield* client
            .SetForgeToken({
              provider: "jira",
              host: "jira.example.test",
              email,
              token: Redacted.make(token)
            })
            .pipe(Effect.flip)
          assert.deepInclude(needed, { problem: "cloud_id_needed" })
          yield* client.SetForgeToken({
            provider: "jira",
            host: "jira.example.test",
            email,
            token: Redacted.make(token),
            cloudId: "11111111-2222-4333-8444-555555555555"
          })
          yield* follow(addedIssue, "follow-added")
          const { integrations } = yield* client.ListIntegrations({})
          assert.sameMembers(
            integrations.map(({ provider, host }) => `${provider} ${host}`),
            ["jira team.atlassian.net", "jira jira.example.test"]
          )
          for (const kept of [email, token, "11111111-2222-4333-8444-555555555555"]) {
            assert.notInclude(JSON.stringify(integrations), kept)
          }

          // Waits for the log to show what `found` looks for, a round at a time.
          const waitFor = <A>(
            what: string,
            found: (changes: ReadonlyArray<unknown>) => A | undefined
          ) =>
            Effect.gen(function* () {
              for (let tries = 0; tries < 120; tries++) {
                const { changes } = yield* client.ReadChanges({ limit: 1000 })
                const result = found(changes.map(({ change }) => change))
                if (result !== undefined) return result
                yield* Effect.sleep("500 millis")
              }
              return assert.fail(`Never saw ${what}`)
            })
          yield* waitFor("the cloud issue read", metadataOf(cloudIssue))
          yield* waitFor("the added site's issue read", metadataOf(addedIssue))

          const now = Date.now()
          jira.setIssue({
            ...issueAt("OPS-1", "10001"),
            status: done,
            updatedAt: now,
            history: [{ at: now, to: done.id, author: lead }],
            comments: [{ id: "500", author: lead, text: "Shipped.", createdAt: now }]
          })
          const told = yield* waitFor("the change told", (changes) => {
            const events = changes.flatMap((change) => {
              const found = change as { type: string; record?: { event: { type: string } } }
              return found.type === "event" && found.record !== undefined
                ? [found.record.event]
                : []
            })
            return events.length >= 2 ? events : undefined
          })
          assert.deepStrictEqual(
            told.map((event) => {
              const { type, author, ...rest } = event as {
                type: string
                author: unknown
                state?: string
                status?: string
                body?: string
              }
              return [type, author, rest.state ?? rest.body, rest.status]
            }),
            [
              [
                "forge_comment_added",
                { provider: "jira", login: "Lead", trust: "vouched" },
                "Shipped.",
                undefined
              ],
              [
                "forge_state_changed",
                { provider: "jira", login: "Lead", trust: "vouched" },
                "closed",
                "Done"
              ]
            ]
          )
          // Every request with credentials went to the gateway's path, by Basic auth.
          for (const asked of jira.asked) {
            if (asked.authorization === undefined) {
              assert.strictEqual(new URL(asked.url).pathname, "/_edge/tenant_info")
            } else {
              assert.match(new URL(asked.url).pathname, /^\/ex\/jira\/11111111-/)
              assert.match(asked.authorization, /^Basic /)
            }
          }
        }).pipe(Effect.provide(rpcOn(server, "/rpc/manager")))
      }).pipe(Effect.provide(rpcOn(server, "/rpc/client")))
    }).pipe(Effect.scoped),
  90_000
)

it.live("keeps to its own SQLite file, whatever database this process was told of", () =>
  Effect.gen(function* () {
    const name = "KUNKODO_COORDINATOR_DATABASE_URL"
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const before = process.env[name]
        process.env[name] = "postgres://127.0.0.1:1/not-for-tests"
        return before
      }),
      (before) =>
        Effect.sync(() => {
          if (before === undefined) delete process.env[name]
          else process.env[name] = before
        })
    )
    const server = yield* start(yield* tempRoot)
    const fs = yield* FileSystem.FileSystem
    assert.isTrue(yield* fs.exists(join(server.directory, "coordinator.sqlite")))
  }).pipe(Effect.provide(NodeFileSystem.layer))
)

it.live("never prints the database's password when it cannot start", () =>
  Effect.gen(function* () {
    // Named, so that a failure says which without its URL.
    const refused: Record<string, string> = {
      "no //": "postgres:kunkodo:REVIEW_CANARY@127.0.0.1/db?host=127.0.0.1&port=1&user=kunkodo",
      "a port that is none": "postgres://kunkodo:REVIEW_CANARY@127.0.0.1:port/db",
      "a password parameter": "postgres://127.0.0.1:1/db?user=kunkodo&password=REVIEW_CANARY",
      "a stray %": "postgres://kunkodo:%REVIEW_CANARY@127.0.0.1:1/db",
      "an unknown parameter": "postgres://kunkodo:REVIEW_CANARY@127.0.0.1:1/db?constructor=oops"
    }
    const accepted: Record<string, string> = {
      "nothing listening": "postgres://kunkodo:REVIEW_CANARY@127.0.0.1:1/db"
    }
    if (hasTestPostgres) {
      // Postgres repeats the name of a database that is not there. The form
      // with no `//` once named one after the credentials.
      const url = new URL(Redacted.value(yield* testPostgres))
      const { host, hostname, port, username } = url
      refused["no //, at a Postgres"] =
        `postgres:${username}:REVIEW_CANARY@${host}/db?host=${hostname}&port=${port}&user=${username}`
      url.password = "REVIEW_CANARY"
      url.pathname = "/not-there"
      accepted["a database that is not there"] = url.href
    }
    for (const [name, url] of Object.entries({ ...refused, ...accepted })) {
      const { code, output } = yield* start(yield* tempRoot, "", {
        KUNKODO_COORDINATOR_DATABASE_URL: url
      }).pipe(Effect.flip)
      assert.strictEqual(code, 1, name)
      assert.notInclude(output, "REVIEW_CANARY", name)
      if (name in refused) assert.include(output, "KUNKODO_COORDINATOR_DATABASE_URL", name)
    }
  })
)

// The built server's own Postgres client, and its lock, where there is a
// Postgres to run on.
it.live.skipIf(!hasTestPostgres)(
  "keeps a team's record in Postgres, one process at a time, and stops once its lock is lost",
  () =>
    Effect.gen(function* () {
      const url = yield* makePostgresDatabase
      const environment = { KUNKODO_COORDINATOR_DATABASE_URL: Redacted.value(url) }
      yield* Effect.gen(function* () {
        const first = yield* start(yield* tempRoot, "", environment)
        yield* enrollAdmin(first)
        // Another container on the same database: a data directory of its own.
        const starting = yield* Effect.forkChild(start(yield* tempRoot, "", environment), {
          startImmediately: true
        })
        yield* locksBecome(true, false)
        const before = yield* Effect.gen(function* () {
          const client = yield* RpcClient.make(ClientCoordinatorRpcs)
          const { workstream } = yield* client.CreateWorkstream({
            title: "On Postgres",
            idempotencyKey: "create"
          })
          const { changeLogId } = yield* client.Health()
          assert.isUndefined(starting.pollUnsafe())
          // Shutdown can close the connection before the answer reaches us.
          yield* Effect.result(client.Shutdown())
          return { workstream, changeLogId }
        }).pipe(Effect.provide(rpcOn(first, "/rpc/client")), Effect.scoped)
        assert.deepStrictEqual(yield* first.exited, { code: 0, signal: null })

        const second = yield* Fiber.join(starting)
        assert.include(second.log(), "Waiting for it to stop")
        yield* Effect.gen(function* () {
          const client = yield* RpcClient.make(ClientCoordinatorRpcs)
          assert.strictEqual((yield* client.Health()).changeLogId, before.changeLogId)
          assert.deepStrictEqual(yield* client.ListWorkstreams({}), {
            workstreams: [before.workstream]
          })
        }).pipe(Effect.provide(rpcOn(second, "/rpc/client")), Effect.scoped)
        const fs = yield* FileSystem.FileSystem
        assert.isFalse(yield* fs.exists(join(second.directory, "coordinator.sqlite")))

        yield* endLockHolder
        assert.deepStrictEqual(yield* second.exited, { code: 1, signal: null })
        assert.include(second.log(), "DatabaseLockLost")
      }).pipe(Effect.provide(layerPostgres(url)))
    }).pipe(Effect.provide(NodeFileSystem.layer))
)

/** Waits until another session waits for a lock on `changes`. */
const changesAwaited = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const waiting = sql`
    SELECT 1 FROM pg_locks WHERE relation = 'changes'::regclass AND NOT granted
  `
  while ((yield* waiting).length === 0) yield* Effect.sleep("20 millis")
})

it.live.skipIf(!hasTestPostgres)(
  "starts nothing more once its lock is lost while it migrates",
  () =>
    Effect.gen(function* () {
      const url = yield* makePostgresDatabase
      const root = yield* tempRoot
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const fs = yield* FileSystem.FileSystem
        yield* runMigrationsThrough(6)
        const starting = yield* sql.withTransaction(
          Effect.gen(function* () {
            // The next migration changes this table, so it waits here.
            yield* sql`LOCK TABLE changes IN ACCESS EXCLUSIVE MODE`
            const fiber = yield* Effect.forkScoped(
              start(root, "", { KUNKODO_COORDINATOR_DATABASE_URL: Redacted.value(url) }),
              { startImmediately: true }
            )
            yield* changesAwaited
            yield* endLockHolder
            yield* locksBecome()
            // It ends while the table is still locked. Were it to wait for that,
            // the lock would go now, and it would go on.
            yield* Fiber.await(fiber).pipe(Effect.timeoutOption("10 seconds"))
            return fiber
          })
        )
        const { code, output } = yield* Fiber.join(starting).pipe(Effect.flip)
        assert.strictEqual(code, 1)
        assert.include(output, "DatabaseLockLost")
        assert.notInclude(output, "Listening on")
        assert.isFalse(yield* fs.exists(clientTokenPath(join(root, "workstream-coordinator"))))
        assert.deepStrictEqual(
          yield* sql`SELECT MAX(migration_id) AS last FROM effect_sql_migrations`,
          [{ last: 6 }]
        )
      }).pipe(Effect.provide(layerPostgres(url)))
    }).pipe(Effect.provide(NodeFileSystem.layer))
)

it.live.skipIf(!hasTestPostgres)(
  "stops once its lock is lost, though a write is stuck in the database",
  () =>
    Effect.gen(function* () {
      const url = yield* makePostgresDatabase
      const server = yield* start(yield* tempRoot, "", {
        KUNKODO_COORDINATOR_DATABASE_URL: Redacted.value(url)
      })
      yield* enrollAdmin(server)
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`LOCK TABLE changes IN ACCESS EXCLUSIVE MODE`
            const client = yield* RpcClient.make(ClientCoordinatorRpcs)
            yield* Effect.forkScoped(
              client.CreateWorkstream({ title: "Stuck", idempotencyKey: "stuck" })
            )
            yield* changesAwaited
            yield* endLockHolder
            const exited = yield* server.exited.pipe(Effect.timeoutOption("15 seconds"))
            assert.deepStrictEqual(Option.getOrUndefined(exited), { code: 1, signal: null })
          })
        )
      }).pipe(Effect.provide([layerPostgres(url), rpcOn(server, "/rpc/client")]), Effect.scoped)
    })
)
