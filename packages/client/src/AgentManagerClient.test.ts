import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  accessKey,
  challengeParameter,
  challengePath,
  HealthStatus,
  makeNonce,
  presentedProof,
  proveServer,
  rpcSubprotocol,
  verifyClient
} from "@kunkodo/protocol"
import { Effect, Layer, Redacted, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import {
  FetchHttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import type * as NetAddress from "effect/net/NetAddress"
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"
import { TestClock } from "effect/testing"
import { AgentManagerClient, type Connection, rpcUrl } from "./AgentManagerClient.ts"
import { RetryNow } from "./RetryNow.ts"
import { fakeListener } from "./test/FakeListener.ts"
import { until } from "./test/FakeManager.ts"
import { fakeWebSockets } from "./test/FakeWebSockets.ts"

// One call of `ClientManagerRpcs` is enough to test the transport. The Agent
// Manager's own tests run this client against the whole server.
const HealthRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never })
)

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))
const token = Redacted.make("a-token_of-the-characters-that-one-is-made-of")

/** What the server got with each request: the nonce of a challenge, or the subprotocols of a WebSocket. */
const got: Array<{ authority: string; nonce?: string; offered?: string | undefined }> = []

// As much of the Agent Manager as a client needs to get through to its RPCs:
// it answers challenges, and writes down what a WebSocket offers.
const Challenges = HttpRouter.add("GET", challengePath, (request) =>
  Effect.gen(function* () {
    const authority = request.headers.host ?? ""
    const clientNonce =
      new URL(request.url, "http://localhost").searchParams.get(challengeParameter) ?? ""
    const key = yield* accessKey(token)
    const nonce = yield* makeNonce
    const proof = yield* proveServer("agent-manager", key, {
      authority,
      clientNonce,
      serverNonce: nonce
    })
    got.push({ authority, nonce })
    return HttpServerResponse.jsonUnsafe({ nonce, proof })
  }).pipe(Effect.provide(CryptoLive), Effect.orDie)
)
const Recorder = HttpRouter.middleware(
  (app) =>
    Effect.gen(function* () {
      const { headers, url } = yield* HttpServerRequest.HttpServerRequest
      if (url === "/rpc") {
        got.push({ authority: headers.host ?? "", offered: headers["sec-websocket-protocol"] })
      }
      return yield* app
    }),
  { global: true }
)

// A real HTTP server on a random port, serving the group over WebSocket, so
// the round trip goes through the same transport the apps use. Like the Agent
// Manager, it answers with the first subprotocol that is offered.
const ServerLive = HttpRouter.serve(
  Layer.mergeAll(
    Recorder,
    Challenges,
    RpcServer.layerHttp({ group: HealthRpcs, path: "/rpc" }).pipe(
      Layer.provide(
        HealthRpcs.toLayer({
          Health: () => Effect.succeed({ status: "ok", version: "am" })
        })
      )
    )
  ),
  { disableListenLog: true, disableLogger: true }
).pipe(Layer.provide(RpcSerialization.layerJson))

const ClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const { port } = server.address as NetAddress.InetAddress
    return AgentManagerClient.layer({ url: `ws://127.0.0.1:${port}/rpc`, token })
  })
)

const TestLive = ClientLive.pipe(
  Layer.provideMerge(ServerLive),
  Layer.provide(NodeHttpServer.layerTest)
)

const url = "ws://127.0.0.1:7420/rpc"

describe("rpcUrl", () => {
  it("is the WebSocket endpoint at an Agent Manager's address", () => {
    assert.strictEqual(rpcUrl("http://127.0.0.1:7420"), "ws://127.0.0.1:7420/rpc")
    assert.strictEqual(rpcUrl("http://127.0.0.1:7421/"), "ws://127.0.0.1:7421/rpc")
    assert.strictEqual(rpcUrl("https://example.com"), "wss://example.com/rpc")
  })
})

describe("AgentManagerClient", () => {
  it.effect("reports only the failed proof step, then the connection and its loss", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const sockets = fakeWebSockets()
      const states: Connection[] = []
      let attempt = 0
      yield* Layer.build(
        AgentManagerClient.layerNoDeps({
          url,
          token: Effect.suspend(() =>
            ++attempt === 1
              ? Effect.fail("private")
              : Effect.succeed(Redacted.make(listener.state.token))
          ),
          onConnection: (next) => {
            states.push(next)
            throw new Error("subscriber")
          }
        }).pipe(Layer.provide([listener.layer, sockets.layer]))
      )
      yield* TestClock.adjust("400 millis")
      assert.deepEqual(states, [{ status: "unproven", step: "token" }])
      assert.notInclude(JSON.stringify(states), "private")
      yield* TestClock.adjust("100 millis")
      const socket = yield* sockets.dial(0)
      socket.open()
      yield* TestClock.adjust(1)
      assert.deepEqual(states.at(-1), { status: "live" })
      socket.refuse()
      yield* TestClock.adjust(1)
      assert.deepEqual(
        states.map((s) => s.status),
        ["unproven", "live", "retrying"]
      )
      yield* TestClock.adjust("1 second")
      const next = yield* sockets.dial(1)
      next.open()
      yield* until(() => states.length === 4)
      assert.deepEqual(states.at(-1), { status: "live" })
    })
  )

  it.effect(
    "reports a silent listener as retrying and a wrong proof as unproven once per attempt",
    () =>
      Effect.gen(function* () {
        let silent = true
        const listener = fakeListener(({ nonce }) =>
          silent ? "never" : { body: { nonce, proof: "A".repeat(43) } }
        )
        const sockets = fakeWebSockets()
        const states: Connection[] = []
        yield* Layer.build(
          AgentManagerClient.layerNoDeps({
            url,
            token,
            onConnection: (next) => states.push(next)
          }).pipe(Layer.provide([listener.layer, sockets.layer]))
        )
        yield* until(() => listener.asked.length === 1)
        yield* TestClock.adjust("10 seconds")
        assert.deepEqual(states, [{ status: "retrying" }])
        silent = false
        yield* TestClock.adjust(500)
        yield* until(() => states.length === 2)
        assert.deepEqual(states, [{ status: "retrying" }, { status: "unproven", step: "listener" }])
        assert.isEmpty(sockets.dialled)
      })
  )

  it.effect("tries again at once when asked, rather than at the next backoff", () =>
    Effect.gen(function* () {
      const sockets = fakeWebSockets()
      const states: Connection[] = []
      const retryNow = new RetryNow()
      yield* Layer.build(
        AgentManagerClient.layerNoDeps({
          url,
          token,
          retryNow,
          onConnection: (next) => states.push(next)
        }).pipe(Layer.provide([FetchHttpClient.layer, sockets.layer]))
      )
      yield* until(() => states.length === 1)
      // Without the clock moving: the engineer's Retry.
      assert.isTrue(retryNow.now())
      yield* until(() => states.length === 2)
      assert.deepEqual(states, [{ status: "retrying" }, { status: "retrying" }])
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, () =>
        Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))
      )
    )
  )

  it.effect("retries a refused challenge connection before opening any WebSocket", () =>
    Effect.gen(function* () {
      const sockets = fakeWebSockets()
      const states: Connection[] = []
      yield* Layer.build(
        AgentManagerClient.layerNoDeps({
          url,
          token,
          onConnection: (next) => states.push(next)
        }).pipe(Layer.provide([FetchHttpClient.layer, sockets.layer]))
      )
      yield* until(() => states.length === 1)
      yield* TestClock.adjust(500)
      yield* until(() => states.length === 2)
      assert.deepEqual(states, [{ status: "retrying" }, { status: "retrying" }])
      assert.isEmpty(sockets.dialled)
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, () =>
        Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))
      )
    )
  )

  it.live("calls Health over a WebSocket that it opened with a proof of its token", () =>
    Effect.gen(function* () {
      const client = yield* AgentManagerClient
      assert.deepStrictEqual(yield* client.Health(), { status: "ok", version: "am" })
      // With the runtime's own fetch, WebSocket and Web Crypto: a challenge,
      // then a WebSocket with a proof over that challenge's nonce.
      assert.strictEqual(got.length, 2)
      const [challenge, webSocket] = got
      assert.isDefined(challenge?.nonce)
      assert.include(webSocket?.offered, rpcSubprotocol)
      const presented = presentedProof(webSocket?.offered)
      assert.strictEqual(presented?.nonce, challenge?.nonce)
      const exchange = {
        authority: webSocket?.authority ?? "",
        serverNonce: presented?.nonce ?? ""
      }
      const key = yield* accessKey(token)
      assert.isTrue(
        yield* verifyClient("agent-manager", key, exchange, presented?.proof ?? "").pipe(
          Effect.provide(CryptoLive)
        )
      )
      assert.notInclude(JSON.stringify(got), Redacted.value(token))
    }).pipe(Effect.provide(TestLive))
  )

  it.effect(
    "opens no WebSocket to a listener that cannot prove the token, however often it tries",
    () =>
      Effect.gen(function* () {
        // Another program at the Agent Manager's address, while that is down.
        const listener = fakeListener(({ nonce }) => ({ body: { nonce, proof: "A".repeat(43) } }))
        const webSockets = fakeWebSockets()
        yield* Layer.build(
          AgentManagerClient.layerNoDeps({ url, token }).pipe(
            Layer.provide([listener.layer, webSockets.layer])
          )
        )
        while (listener.asked.length === 0) yield* Effect.yieldNow
        // Each answer is checked with WebCrypto, which the test clock does not
        // drive: time that passes during a check is lost to the next wait. So
        // time moves on, and the test yields, until enough attempts are made.
        for (let turns = 0; listener.asked.length <= 5 && turns < 100_000; turns++) {
          yield* TestClock.adjust("5 seconds")
          yield* Effect.yieldNow
        }
        assert.isAbove(listener.asked.length, 5)
        assert.deepStrictEqual(webSockets.dialled, [])
        // All that it ever got: random numbers, a new one each time.
        const nonces = new Set(listener.asked.map(({ clientNonce }) => clientNonce))
        assert.strictEqual(nonces.size, listener.asked.length)
        for (const { url: asked, headers } of listener.asked) {
          assert.match(
            asked,
            /^http:\/\/127\.0\.0\.1:7420\/access\/challenge\?client=[\w-]{43}&service=agent-manager$/
          )
          assert.deepStrictEqual(headers, {})
        }
        assert.notInclude(JSON.stringify(listener.asked), Redacted.value(token))
      })
  )

  it.effect("proves itself anew for each connection, with the token of the moment", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const webSockets = fakeWebSockets()
      // As the desktop app's page asks its main process, which reads the file.
      const fromHost = Effect.sync(() => Redacted.make(listener.state.token))
      yield* Layer.build(
        AgentManagerClient.layerNoDeps({ url, token: fromHost }).pipe(
          Layer.provide([listener.layer, webSockets.layer])
        )
      )
      const first = yield* webSockets.dial(0)
      assert.strictEqual(first.url, url)
      assert.isTrue(yield* listener.admits(url, first.offered))

      // The Agent Manager has started again, with a new token.
      listener.state.token = "another-token-of-the-agent-manager_23456789"
      first.refuse()
      yield* TestClock.adjust("500 millis")
      const second = yield* webSockets.dial(1)
      assert.notDeepEqual(second.offered, first.offered)
      assert.isTrue(yield* listener.admits(url, second.offered))
      assert.strictEqual(listener.asked.length, 2)
    })
  )

  it.effect("waits for a token that its host does not have yet", () =>
    Effect.gen(function* () {
      const listener = fakeListener()
      const webSockets = fakeWebSockets()
      let asked = 0
      // As before the Agent Manager's first start: there is no file to read.
      const fromHost = Effect.suspend(() =>
        ++asked < 3
          ? Effect.fail("no file yet")
          : Effect.succeed(Redacted.make(listener.state.token))
      )
      yield* Layer.build(
        AgentManagerClient.layerNoDeps({ url, token: fromHost }).pipe(
          Layer.provide([listener.layer, webSockets.layer])
        )
      )
      yield* TestClock.adjust("500 millis")
      assert.deepStrictEqual([asked, listener.asked.length, webSockets.dialled.length], [2, 0, 0])
      yield* TestClock.adjust("750 millis")
      const first = yield* webSockets.dial(0)
      assert.isTrue(yield* listener.admits(url, first.offered))
    })
  )
})
