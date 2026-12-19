import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ClientCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import type * as NetAddress from "effect/net/NetAddress"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { CoordinatorClient } from "./CoordinatorClient.ts"

// A real HTTP server on a random port, serving the group over WebSocket, so
// the round trip goes through the same transport the apps use.
const ServerLive = HttpRouter.serve(
  RpcServer.layerHttp({ group: ClientCoordinatorRpcs, path: "/rpc/client" }).pipe(
    Layer.provide(
      ClientCoordinatorRpcs.toLayer({
        Shutdown: () => Effect.succeed({}),
        Health: () => Effect.succeed({ status: "ok", version: "co" })
      })
    )
  ),
  { disableListenLog: true, disableLogger: true }
).pipe(Layer.provide(RpcSerialization.layerJson))

const ClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const { port } = server.address as NetAddress.InetAddress
    return CoordinatorClient.layer(`ws://127.0.0.1:${port}/rpc/client`)
  })
)

const TestLive = ClientLive.pipe(
  Layer.provideMerge(ServerLive),
  Layer.provide(NodeHttpServer.layerTest)
)

describe("CoordinatorClient", () => {
  it.live("calls Health over WebSocket", () =>
    Effect.gen(function* () {
      const client = yield* CoordinatorClient
      assert.deepStrictEqual(yield* client.Health(), { status: "ok", version: "co" })
    }).pipe(Effect.provide(TestLive))
  )
})
