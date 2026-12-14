import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { AgentManagerRpcs, CoordinatorRpcs } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import type * as NetAddress from "effect/net/NetAddress"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { AgentManagerClient, CoordinatorClient } from "../src/index.ts"

// A real HTTP server on a random port, serving both client-facing groups
// over WebSocket, so the round trip goes through the same transport the
// apps use.
const ServerLive = HttpRouter.serve(
  Layer.mergeAll(
    RpcServer.layerHttp({ group: AgentManagerRpcs, path: "/agent-manager" }).pipe(
      Layer.provide(
        AgentManagerRpcs.toLayer({ Health: () => Effect.succeed({ status: "ok", version: "am" }) })
      )
    ),
    RpcServer.layerHttp({ group: CoordinatorRpcs, path: "/coordinator" }).pipe(
      Layer.provide(
        CoordinatorRpcs.toLayer({ Health: () => Effect.succeed({ status: "ok", version: "co" }) })
      )
    )
  ),
  { disableListenLog: true, disableLogger: true }
).pipe(Layer.provide(RpcSerialization.layerJson))

const ClientsLive = Layer.unwrap(
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const { port } = server.address as NetAddress.InetAddress
    return Layer.mergeAll(
      AgentManagerClient.layer(`ws://127.0.0.1:${port}/agent-manager`),
      CoordinatorClient.layer(`ws://127.0.0.1:${port}/coordinator`)
    )
  })
)

const TestLive = ClientsLive.pipe(
  Layer.provideMerge(ServerLive),
  Layer.provide(NodeHttpServer.layerTest)
)

describe("RPC clients over WebSocket", () => {
  it.live("calls Health on the Agent Manager group", () =>
    Effect.gen(function* () {
      const client = yield* AgentManagerClient
      assert.deepStrictEqual(yield* client.Health(), { status: "ok", version: "am" })
    }).pipe(Effect.provide(TestLive))
  )

  it.live("calls Health on the Coordinator group", () =>
    Effect.gen(function* () {
      const client = yield* CoordinatorClient
      assert.deepStrictEqual(yield* client.Health(), { status: "ok", version: "co" })
    }).pipe(Effect.provide(TestLive))
  )
})
