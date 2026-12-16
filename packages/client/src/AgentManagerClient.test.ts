import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { HealthStatus } from "@kunkodo/protocol"
import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import type * as NetAddress from "effect/net/NetAddress"
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"
import { AgentManagerClient } from "./AgentManagerClient.ts"

// One call of `ClientManagerRpcs` is enough to test the transport. The Agent
// Manager's own tests run this client against the whole server.
const HealthRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never })
)

// A real HTTP server on a random port, serving the group over WebSocket, so
// the round trip goes through the same transport the apps use.
const ServerLive = HttpRouter.serve(
  RpcServer.layerHttp({ group: HealthRpcs, path: "/rpc" }).pipe(
    Layer.provide(
      HealthRpcs.toLayer({
        Health: () => Effect.succeed({ status: "ok", version: "am" })
      })
    )
  ),
  { disableListenLog: true, disableLogger: true }
).pipe(Layer.provide(RpcSerialization.layerJson))

const ClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const { port } = server.address as NetAddress.InetAddress
    return AgentManagerClient.layer(`ws://127.0.0.1:${port}/rpc`)
  })
)

const TestLive = ClientLive.pipe(
  Layer.provideMerge(ServerLive),
  Layer.provide(NodeHttpServer.layerTest)
)

describe("AgentManagerClient", () => {
  it.live("calls Health over WebSocket", () =>
    Effect.gen(function* () {
      const client = yield* AgentManagerClient
      assert.deepStrictEqual(yield* client.Health(), { status: "ok", version: "am" })
    }).pipe(Effect.provide(TestLive))
  )
})
