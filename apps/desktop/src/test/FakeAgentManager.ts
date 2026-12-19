// As much of the Agent Manager as the main process talks to: the challenge,
// `Health` and `Shutdown`, over a real HTTP server on a free port. Only the
// tests import this.
import { NodeHttpServer } from "@effect/platform-node"
import {
  accessKey,
  challengeParameter,
  challengePath,
  HealthStatus,
  makeNonce,
  proveServer
} from "@kunkodo/protocol"
import { Effect, Layer, type Redacted, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import type * as NetAddress from "effect/net/NetAddress"
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"

// The two calls of `ClientManagerRpcs` that the main process makes.
const AgentManagerRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never }),
  Rpc.make("Shutdown", { payload: Schema.Void, success: Schema.Struct({}), error: Schema.Never })
)

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

export interface FakeAgentManagerState {
  /** The token that it proves. */
  token: Redacted.Redacted<string>
  version: string
  /** Whether it answers the challenge: not while it is starting (503), and, as another program, with something else (404). */
  ready: boolean | "other"
  shutdowns: number
}

export const fakeAgentManager = (state: FakeAgentManagerState) => {
  const challenges = HttpRouter.add("GET", challengePath, (request) =>
    Effect.gen(function* () {
      if (state.ready === "other") return HttpServerResponse.text("not here", { status: 404 })
      if (!state.ready) return HttpServerResponse.text("starting", { status: 503 })
      const authority = request.headers.host ?? ""
      const clientNonce =
        new URL(request.url, "http://localhost").searchParams.get(challengeParameter) ?? ""
      const key = yield* accessKey(state.token)
      const nonce = yield* makeNonce
      const proof = yield* proveServer("agent-manager", key, {
        authority,
        clientNonce,
        serverNonce: nonce
      })
      return HttpServerResponse.jsonUnsafe({ nonce, proof })
    }).pipe(Effect.provide(CryptoLive), Effect.orDie)
  )
  const page = HttpRouter.add("GET", "/", HttpServerResponse.text("Kunkodo"))
  const rpcs = RpcServer.layerHttp({ group: AgentManagerRpcs, path: "/rpc" }).pipe(
    Layer.provide(
      AgentManagerRpcs.toLayer({
        Health: () => Effect.sync(() => ({ status: "ok" as const, version: state.version })),
        Shutdown: () =>
          Effect.sync(() => {
            state.shutdowns++
            return {}
          })
      })
    )
  )
  return HttpRouter.serve(Layer.mergeAll(challenges, page, rpcs), {
    disableListenLog: true,
    disableLogger: true
  }).pipe(Layer.provide(RpcSerialization.layerJson), Layer.provideMerge(NodeHttpServer.layerTest))
}

/** The port that the test server took. */
export const fakePort = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer
  return (server.address as NetAddress.InetAddress).port
})
