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
  rpcSubprotocol
} from "@kunkodo/protocol"
import { Effect, FileSystem, Layer, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient } from "effect/rpc"
import { Socket } from "effect/socket"
import { connect } from "node:net"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import packageJson from "../package.json" with { type: "json" }
import {
  type BuiltServer,
  CryptoLive,
  proofFor,
  start,
  tempRoot,
  tokenOf,
  requestTo,
  urlOf
} from "./support/BuiltServer.ts"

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
      subprotocol: rpcSubprotocol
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
    const expected = { status: "ok", version: packageJson.version }
    assert.notStrictEqual(expected.version, "0.0.0")
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ManagerCoordinatorRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
    }).pipe(Effect.provide(rpcOn(server, "/rpc/manager")), Effect.scoped)
    yield* Effect.gen(function* () {
      const client = yield* RpcClient.make(ClientCoordinatorRpcs)
      assert.deepStrictEqual(yield* client.Health(), expected)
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
