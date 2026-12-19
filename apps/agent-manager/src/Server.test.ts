import { assert, describe, it } from "@effect/vitest"
import { NodeServices } from "@effect/platform-node"
import { layerWebSocketProtocol } from "@kunkodo/client"
import { clientTokenPath } from "@kunkodo/data-directory"
import {
  AbsolutePath,
  AccessChallenge,
  accessKey,
  accessServiceParameter,
  AgentKind,
  challengeParameter,
  challengePath,
  desktopOrigin,
  DisplayName,
  makeNonce,
  PermissionOutcome,
  PermissionRequest,
  PermissionRequestId,
  Project,
  ProjectId,
  Prompt,
  proveClient,
  rpcSubprotocol,
  Session,
  SessionId,
  subprotocolsWith,
  UserMessageId,
  verifyServer
} from "@kunkodo/protocol"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Redacted,
  Schema,
  Stream
} from "effect"
import { Rpc, RpcClient, RpcGroup } from "effect/rpc"
import { connect as connectTo } from "node:net"
import { networkInterfaces } from "node:os"
import { FakeDriver } from "./test/FakeDriver.ts"
import { Git } from "./Git.ts"
import { contentSecurityPolicy } from "@kunkodo/local-server"
import { pageHtml } from "./PlaceholderPage.ts"
import { seedRepository, writeFile } from "./test/TestGit.ts"
import { asks, brief, ended, says, text } from "./test/TestManager.ts"
import {
  answerTo,
  challengeOf,
  clientToken,
  connect,
  proofFor,
  serverAddress,
  serverAt,
  statusOf
} from "./test/TestServer.ts"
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
  options: Omit<NonNullable<Parameters<typeof serverAt>[1]>, "port"> = {}
) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      yield* test.pipe(Effect.provide(serverAt(dataDir, options)))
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
  `0.0.0.0:${port}`,
  // Another program can serve this name on IPv6, at the same port.
  `localhost:${port}`,
  `LOCALHOST:${port}`,
  `[::1]:${port}`
]
const foreignOrigins = (port: number) => [
  "https://evil.example",
  "null",
  "file://",
  "",
  // Another server on this machine.
  "http://localhost:3000",
  "http://127.0.0.1",
  // Its own page has no script, so nothing of ours sends its origin.
  `http://127.0.0.1:${port}`,
  `http://localhost:${port}`,
  `https://localhost:${port}`,
  `http://localhost:${port}.evil.example`,
  `http://evil.example:${port}`,
  `http://localhost:${port}, https://evil.example`,
  // The desktop app's, nearly.
  "kunkodo://other",
  "kunkodo://app.evil.example",
  "KUNKODO://APP",
  "kunkodo://app/",
  `${desktopOrigin}, https://evil.example`
]

/** Opens a WebSocket as a page or a Node program does, and says how that went. */
const openWebSocket = (url: string, subprotocols: ReadonlyArray<string>) =>
  Effect.tryPromise(
    () =>
      new Promise<{ opened: boolean; subprotocol: string; closeCode: number }>((resolve) => {
        const socket = new WebSocket(url, [...subprotocols])
        let opened = false
        socket.addEventListener("open", () => {
          opened = true
          socket.close(1000)
        })
        socket.addEventListener("close", ({ code }) =>
          resolve({ opened, subprotocol: socket.protocol, closeCode: code })
        )
      })
  )

/** The status and the subprotocol with which the server answers an offer of some. */
const answerOf = (subprotocols: ReadonlyArray<string>) =>
  answerTo({ subprotocols }).pipe(
    Effect.map(({ status, subprotocol }) => ({ status, subprotocol }))
  )

/** What the server of the test that asks for it has logged. */
const logged: Array<string> = []

const unit = (character: string) => character.repeat(43)
/** The token of another Agent Manager: well-formed, and not this one's. */
const foreignToken = Redacted.make(unit("f"))

describe("who may connect", () => {
  serverTest(
    "lets in a client that has the token, and shows it that it has the token too",
    Effect.gen(function* () {
      const client = yield* connect()
      assert.strictEqual((yield* client.Health()).status, "ok")
    }).pipe(Effect.scoped)
  )

  serverTest(
    "answers a challenge for anyone, with a proof that it has the token and nothing else of it",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const token = yield* clientToken
      const authority = `127.0.0.1:${port}`
      const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(AccessChallenge))
      const answers = []
      for (const clientNonce of [yield* makeNonce, yield* makeNonce, unit("c"), unit("c")]) {
        const { status, headers, body } = yield* challengeOf(
          `?${challengeParameter}=${clientNonce}&${accessServiceParameter}=agent-manager`
        )
        assert.strictEqual(status, 200)
        assert.match(headers.get("content-type") ?? "", /^application\/json/)
        assert.strictEqual(headers.get("cache-control"), "no-store")
        assert.strictEqual(headers.get("content-security-policy"), contentSecurityPolicy)
        // A program that is no page gets nothing about origins.
        assert.isNull(headers.get("access-control-allow-origin"))
        const { nonce: serverNonce, proof } = yield* decode(body)
        assert.deepStrictEqual(Object.keys(JSON.parse(body)).toSorted(), ["nonce", "proof"])
        const exchange = { authority, clientNonce, serverNonce }
        assert.isTrue(
          yield* verifyServer("agent-manager", yield* accessKey(token), exchange, proof)
        )
        assert.isFalse(
          yield* verifyServer("workstream-coordinator", yield* accessKey(token), exchange, proof)
        )
        // Not from a server with another token, and not for another address.
        assert.isFalse(
          yield* verifyServer("agent-manager", yield* accessKey(foreignToken), exchange, proof)
        )
        const elsewhere = { ...exchange, authority: `127.0.0.1:${port + 1}` }
        assert.isFalse(
          yield* verifyServer("agent-manager", yield* accessKey(token), elsewhere, proof)
        )
        assert.notInclude(body, Redacted.value(token))
        answers.push(serverNonce, proof)
      }
      // A nonce of its own each time, also for the same question.
      assert.strictEqual(new Set(answers).size, answers.length)
    })
  )

  serverTest(
    "accepts the original Agent Manager exchange and keeps its nonce on the original label",
    Effect.gen(function* () {
      const legacy = yield* proofFor(undefined, "legacy-agent-manager", true)
      const { authority, clientNonce, challenge, key } = legacy
      const exchange = { authority, clientNonce, serverNonce: challenge.nonce }
      assert.isTrue(yield* verifyServer("legacy-agent-manager", key, exchange, challenge.proof))
      assert.deepStrictEqual(yield* answerOf(legacy.subprotocols), {
        status: 101,
        subprotocol: rpcSubprotocol
      })

      const scoped = yield* proofFor(undefined, "legacy-agent-manager")
      const old = yield* proofFor(undefined, "agent-manager", true)
      for (const { subprotocols } of [scoped, old]) {
        assert.strictEqual((yield* answerOf(subprotocols)).status, 401)
      }
    })
  )

  serverTest(
    "answers no challenge that is not asked for as it should be",
    Effect.gen(function* () {
      const nonce = unit("c")
      for (const query of [
        "",
        "?",
        `?${challengeParameter}=`,
        `?${challengeParameter}=${nonce.slice(1)}`,
        `?${challengeParameter}=${nonce}c`,
        `?${challengeParameter}=${nonce.slice(1)}%2B`,
        `?${challengeParameter}=${nonce}&${challengeParameter}=${nonce}`,
        `?other=${nonce}`
      ]) {
        const { status, body } = yield* challengeOf(query)
        assert.strictEqual(status, 400, query)
        assert.notInclude(body, "nonce")
      }
      // Only to be asked for, and only there.
      const open = { webSocket: false, subprotocols: [] }
      const path = `${challengePath}?${challengeParameter}=${nonce}`
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) {
        assert.strictEqual(yield* statusOf({ ...open, path, method }), 401, method)
      }
      for (const other of [`${challengePath}/`, `/access?${challengeParameter}=${nonce}`]) {
        assert.strictEqual(yield* statusOf({ ...open, path: other }), 401, other)
      }
    })
  )

  serverTest(
    "tells the page of an origin that may connect that it may read the challenge",
    Effect.gen(function* () {
      const query = `?${challengeParameter}=${unit("c")}`
      for (const origin of [desktopOrigin, "http://localhost:5173"]) {
        const { status, headers } = yield* challengeOf(query, { origin })
        assert.strictEqual(status, 200, origin)
        assert.strictEqual(headers.get("access-control-allow-origin"), origin)
        assert.strictEqual(headers.get("vary"), "Origin")
      }
      for (const origin of ["https://evil.example", "null", "http://localhost:5174"]) {
        const { status, headers, body } = yield* challengeOf(query, { origin })
        assert.strictEqual(status, 403, origin)
        assert.isNull(headers.get("access-control-allow-origin"))
        assert.notInclude(body, "proof")
      }
    }),
    { allowedOrigins: ["http://localhost:5173"] }
  )

  serverTest(
    "refuses a connection without a proof of the token, before it is a WebSocket",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const token = yield* clientToken
      const [rpc] = subprotocolsWith("", "")
      const refused = Effect.fnUntraced(function* (
        why: string,
        subprotocols: ReadonlyArray<string>
      ) {
        const answer = yield* answerTo({ subprotocols })
        assert.strictEqual(answer.status, 401, why)
        assert.isUndefined(answer.subprotocol, why)
      })

      yield* refused("nothing offered", [])
      yield* refused("only the RPC's own name", [rpc])
      // What carried the token itself, before it was kept off the wire.
      yield* refused("the token", [rpc, `kunkodo.token.${Redacted.value(token)}`])
      yield* refused("the token in place of a proof", [
        rpc,
        `kunkodo.proof.${(yield* proofFor()).challenge.nonce}.${Redacted.value(token)}`
      ])

      // A proof under the token of another Agent Manager. Its nonce is spent
      // on it: the right proof for it comes too late.
      const foreign = yield* proofFor(foreignToken)
      yield* refused("another token", foreign.subprotocols)
      const coordinator = yield* proofFor(token, "workstream-coordinator")
      yield* refused("the Coordinator's label under this token", coordinator.subprotocols)
      const late = yield* proveClient("agent-manager", yield* accessKey(token), {
        authority: foreign.authority,
        serverNonce: foreign.challenge.nonce
      })
      yield* refused("a second try", subprotocolsWith(foreign.challenge.nonce, late))

      // The right proof, over a nonce that this server did not make.
      const key = yield* accessKey(token)
      const authority = `127.0.0.1:${port}`
      const own = yield* makeNonce
      yield* refused(
        "a nonce of the client's own",
        subprotocolsWith(
          own,
          yield* proveClient("agent-manager", key, { authority, serverNonce: own })
        )
      )

      // For another address: what a program on another port could pass on.
      const { challenge } = yield* proofFor()
      const elsewhere = { authority: `127.0.0.1:${port + 1}`, serverNonce: challenge.nonce }
      yield* refused(
        "another address",
        subprotocolsWith(challenge.nonce, yield* proveClient("agent-manager", key, elsewhere))
      )

      // The server's own proof, turned back on it.
      const turned = yield* proofFor()
      yield* refused(
        "the server's proof",
        subprotocolsWith(turned.challenge.nonce, turned.challenge.proof)
      )

      // Not well-formed, each on a new challenge.
      const malformed: ReadonlyArray<(nonce: string, proof: string) => ReadonlyArray<string>> = [
        (nonce, proof) => [rpc, `kunkodo.proof.${nonce}.${proof.slice(1)}`],
        (nonce, proof) => [rpc, `kunkodo.proof.${nonce}.${proof}A`],
        (nonce, proof) => [rpc, `kunkodo.proof.${nonce}${proof}`],
        (nonce, proof) => [rpc, `kunkodo.proof.${proof}`, `kunkodo.proof.${nonce}`],
        (nonce, proof) => [rpc, `kunkodo.PROOF.${nonce}.${proof}`],
        (nonce, proof) => [rpc, nonce, proof],
        // One try for each connection.
        (nonce, proof) => [
          rpc,
          `kunkodo.proof.${nonce}.${unit("A")}`,
          `kunkodo.proof.${nonce}.${proof}`
        ]
      ]
      for (const [index, offer] of malformed.entries()) {
        const fresh = yield* proofFor()
        yield* refused(`malformed ${index}`, offer(fresh.challenge.nonce, fresh.proof))
      }

      // Nor anywhere else that a proof or a token could travel.
      const right = yield* proofFor()
      for (const options of [
        { headers: { authorization: `Bearer ${Redacted.value(token)}` } },
        { headers: { cookie: `token=${Redacted.value(token)}` } },
        { path: `/rpc?token=${Redacted.value(token)}` },
        { path: `/rpc?${right.subprotocols[1]}` }
      ]) {
        assert.strictEqual(yield* statusOf({ ...options, subprotocols: [rpc] }), 401)
      }
      assert.strictEqual(yield* statusOf({ subprotocols: right.subprotocols }), 101)
    })
  )

  serverTest(
    "takes a proof once",
    Effect.gen(function* () {
      const { subprotocols } = yield* proofFor()
      assert.strictEqual(yield* statusOf({ subprotocols }), 101)
      // Whoever saw it go by cannot use it, and neither can the client.
      assert.strictEqual(yield* statusOf({ subprotocols }), 401)
      assert.strictEqual(yield* statusOf({ subprotocols }), 401)
      // Each challenge is its own: several can wait at a time, in any order.
      const [first, second, third] = [yield* proofFor(), yield* proofFor(), yield* proofFor()]
      for (const { subprotocols: waiting } of [second, third, first]) {
        assert.strictEqual(yield* statusOf({ subprotocols: waiting }), 101)
        assert.strictEqual(yield* statusOf({ subprotocols: waiting }), 401)
      }
    })
  )

  serverTest(
    "answers with the subprotocol of the RPC, and never with the one that carries the proof",
    Effect.gen(function* () {
      const offers: ReadonlyArray<(rpc: string, proof: string) => ReadonlyArray<string>> = [
        (rpc, proof) => [rpc, proof],
        (rpc, proof) => [proof, rpc],
        (rpc, proof) => [proof, "another", rpc]
      ]
      for (const offer of offers) {
        const [rpc, proof] = (yield* proofFor()).subprotocols
        assert.strictEqual(rpc, rpcSubprotocol)
        assert.deepStrictEqual(yield* answerOf(offer(rpc, proof)), {
          status: 101,
          subprotocol: rpc
        })
      }
      // A client that offers the proof alone is let in, and gets no answer to
      // repeat it: a browser then ends the connection by itself.
      const [, alone] = (yield* proofFor()).subprotocols
      assert.deepStrictEqual(yield* answerOf([alone]), { status: 101, subprotocol: undefined })
    })
  )

  serverTest(
    "opens for the WebSocket of a page or of Node only with a proof",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const url = `ws://127.0.0.1:${port}/rpc`
      assert.deepStrictEqual(yield* openWebSocket(url, (yield* proofFor()).subprotocols), {
        opened: true,
        subprotocol: rpcSubprotocol,
        closeCode: 1000
      })
      const foreign = yield* proofFor(foreignToken)
      for (const subprotocols of [[], [rpcSubprotocol], foreign.subprotocols]) {
        const refused = yield* openWebSocket(url, subprotocols)
        // All that the runtime tells a client: it did not open.
        assert.deepStrictEqual(refused, { opened: false, subprotocol: "", closeCode: 1006 })
      }
    })
  )

  serverTest(
    "serves the page that says it runs without a proof, and nothing else but a challenge",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      for (const path of ["/", "/?from=a-bookmark"]) {
        const response = yield* Effect.tryPromise(() => fetch(`http://127.0.0.1:${port}${path}`))
        assert.strictEqual(response.status, 200, path)
        assert.match(response.headers.get("content-type") ?? "", /^text\/html/)
        assert.strictEqual(yield* Effect.tryPromise(() => response.text()), pageHtml)
      }
      const open = { webSocket: false, subprotocols: [] }
      for (const path of ["/rpc", "/index.html", "/favicon.ico", "/nothing", "//", "/.", "/rpc/"]) {
        assert.strictEqual(yield* statusOf({ ...open, path }), 401, path)
      }
      // Only to be read.
      for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) {
        assert.strictEqual(yield* statusOf({ ...open, path: "/", method }), 401, method)
      }
      // With a proof there is still nothing but the RPC.
      assert.strictEqual(yield* statusOf({ webSocket: false, path: "/nothing" }), 404)
      // A WebSocket to the page gets the page, not a connection.
      assert.strictEqual(yield* statusOf({ path: "/", subprotocols: [] }), 200)
    })
  )

  serverTest(
    "logs that it refused a proof, and never a proof, a nonce or the token",
    Effect.gen(function* () {
      const driver = yield* FakeDriver
      const token = Redacted.value(yield* clientToken)
      const foreign = yield* proofFor(foreignToken)
      assert.strictEqual(yield* statusOf({ subprotocols: foreign.subprotocols }), 401)
      assert.strictEqual(yield* statusOf({ subprotocols: [] }), 401)
      const replayed = yield* proofFor()
      assert.strictEqual(yield* statusOf({ subprotocols: replayed.subprotocols }), 101)
      assert.strictEqual(yield* statusOf({ subprotocols: replayed.subprotocols }), 401)

      // Requests that are let in and then fail. Effect logs such a failure with
      // the request that it is about, headers and all.
      const failed = [
        { proof: yield* proofFor(), status: 404, path: "/nothing", webSocket: false },
        { proof: yield* proofFor(), status: 404, path: "/nothing", webSocket: true },
        { proof: yield* proofFor(), status: 400, path: "/rpc", webSocket: false }
      ]
      for (const { proof, status, path, webSocket } of failed) {
        const { subprotocols } = proof
        assert.strictEqual(yield* statusOf({ path, webSocket, subprotocols }), status, path)
      }

      // A call that fails with a defect, on a connection of the real client.
      const client = yield* connect()
      Object.defineProperty(driver, "agentStatus", {
        configurable: true,
        get() {
          throw new Error("a defect of the test's")
        }
      })
      yield* client.GetAgentStatus({ agent: "claude" }).pipe(Effect.exit)

      const all = logged.join("\n")
      assert.include(all, "Refused a connection: its proof is wrong")
      assert.include(all, "Refused a connection: its proof is missing")
      assert.include(all, "Refused a connection: its proof is for no challenge that waits for one")
      // What it says of the requests that it served, and of those that failed.
      assert.include(all, "http.status")
      assert.include(all, "RouteNotFound")
      assert.include(all, "a defect of the test's")
      assert.notInclude(all, token)
      assert.notInclude(all, "kunkodo.proof")
      for (const { challenge, proof, clientNonce } of [
        foreign,
        replayed,
        ...failed.map((request) => request.proof)
      ]) {
        for (const part of [challenge.nonce, challenge.proof, proof, clientNonce]) {
          assert.notInclude(all, part)
        }
      }
    }).pipe(Effect.scoped),
    { logged }
  )

  serverTest(
    "lets in the desktop app's page, with a proof",
    Effect.gen(function* () {
      const headers = { origin: desktopOrigin }
      assert.strictEqual(yield* statusOf({ headers }), 101)
      // Any program can say that it is that page.
      assert.strictEqual(yield* statusOf({ headers, subprotocols: [rpcSubprotocol] }), 401)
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
    "refuses every other origin, null and its own included, even with a proof",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      for (const origin of foreignOrigins(port)) {
        assert.strictEqual(yield* statusOf({ headers: { origin } }), 403, origin)
      }
    })
  )

  serverTest(
    "refuses a host by any name but its address, even with the origin to match and a proof",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      for (const host of foreignHosts(port)) {
        assert.strictEqual(yield* statusOf({ headers: { host } }), 403, host)
        const origin = `http://${host}`
        assert.strictEqual(yield* statusOf({ headers: { host, origin } }), 403, host)
        // No challenge either: a proof says which address it was made at.
        const path = `${challengePath}?${challengeParameter}=${unit("c")}`
        assert.strictEqual(
          yield* statusOf({ headers: { host }, path, webSocket: false, subprotocols: [] }),
          403,
          host
        )
      }
    })
  )

  serverTest(
    "guards every route, not only the WebSocket",
    Effect.gen(function* () {
      for (const path of ["/", "/rpc", "/anything", challengePath]) {
        for (const headers of [{ host: "evil.example" }, { origin: "https://evil.example" }]) {
          assert.strictEqual(yield* statusOf({ path, headers, webSocket: false }), 403, path)
        }
      }
    })
  )

  serverTest(
    "lets no site put its page in a frame, and its page load or run nothing",
    Effect.gen(function* () {
      const none: ReadonlyArray<string> = []
      for (const [options, status] of [
        [{ path: "/", webSocket: false, subprotocols: none }, 200],
        // Refused, for want of a proof and for its origin.
        [{ path: "/nothing", webSocket: false, subprotocols: none }, 401],
        [{ path: "/", webSocket: false, headers: { origin: "https://evil.example" } }, 403],
        // Let in, and then failed: no such route, and no WebSocket to upgrade.
        [{ path: "/nothing", webSocket: false }, 404],
        [{ path: "/nothing" }, 404],
        [{ path: "/rpc", webSocket: false }, 400]
      ] as const) {
        const answer = yield* answerTo(options)
        assert.strictEqual(answer.status, status, options.path)
        assert.strictEqual(answer.policy, contentSecurityPolicy, `${options.path} ${status}`)
      }
      assert.include(contentSecurityPolicy, "frame-ancestors 'none'")
      assert.include(contentSecurityPolicy, "default-src 'none'")
    })
  )

  serverTest(
    "closes a connection that sends too large a message, and only that one",
    Effect.gen(function* () {
      const { port } = yield* serverAddress
      const { subprotocols } = yield* proofFor()
      const other = yield* connect()
      const code = yield* Effect.tryPromise(
        () =>
          new Promise<number>((resolve) => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/rpc`, subprotocols)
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
        ["https://kunkodo.example", 101],
        [desktopOrigin, 101],
        ["http://localhost:5174", 403],
        ["https://kunkodo.example:8443", 403]
      ] as const) {
        assert.strictEqual(yield* statusOf({ headers: { origin } }), status, origin)
      }
      // An origin from the settings needs a proof like any other.
      const headers = { origin: "http://localhost:5173" }
      assert.strictEqual(yield* statusOf({ headers, subprotocols: [] }), 401)
    }),
    { allowedOrigins: ["http://localhost:5173", "https://kunkodo.example"] }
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
      // It proves the token as today's does: access is no part of the calls.
      const protocol = yield* Layer.build(
        layerWebSocketProtocol(
          `ws://127.0.0.1:${port}/rpc`,
          proofFor().pipe(
            Effect.map(({ subprotocols }) => subprotocols),
            Effect.orDie
          )
        )
      )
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
      const watcher = yield* connect()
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
        const client = yield* connect()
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

      // Listing models, which nothing has kept yet (a status would be: creating
      // the session just checked it).
      const { models } = driver
      Object.defineProperty(driver, "models", {
        configurable: true,
        get() {
          throw new Error("secret")
        }
      })
      const exit = yield* client.GetAgentOptions({ agent: "claude" }).pipe(Effect.exit)
      assert(Exit.isFailure(exit))
      assert.strictEqual(Cause.hasDies(exit.cause), true)
      assert.notMatch(Cause.pretty(exit.cause), /secret/)
      Object.defineProperty(driver, "models", { value: models, writable: true })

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
          // Without its file, a start would make a new client token.
          const fs = yield* FileSystem.FileSystem
          const token = yield* clientToken
          yield* fs.remove(clientTokenPath(dataDir))

          const error = yield* Effect.void.pipe(
            Effect.provide(serverAt(dataDir), { local: true }),
            Effect.flip
          )
          assert.strictEqual(error._tag, "DataDirectoryInUse")
          assert.strictEqual((yield* client.GetSession({ sessionId })).state, "running")
          // It did not get that far: the token that the first one checks is
          // still the only one.
          assert.strictEqual(yield* fs.exists(clientTokenPath(dataDir)), false)
          const { subprotocols } = yield* proofFor(token)
          assert.strictEqual(yield* statusOf({ subprotocols }), 101)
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
