import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpStaticServer } from "effect/http"
import { AgentManagerRpcs } from "@kunkodo/protocol"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createServer } from "node:http"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { RpcHandlersLive } from "./RpcHandlers.ts"

/** The client ↔ Agent Manager RPC group, over WebSocket at `/rpc`. */
const RpcRoutes = RpcServer.layerHttp({ group: AgentManagerRpcs, path: "/rpc" }).pipe(
  Layer.provide([RpcHandlersLive, RpcSerialization.layerJson])
)

/** The Agent Manager's browser bundle of `packages/ui`, as a single-page app. */
const UiRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* AgentManagerConfig
    return HttpStaticServer.layer({ root: config.uiDir, spa: true })
  })
)

const HttpLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* AgentManagerConfig
    return NodeHttpServer.layer(createServer, { port: config.port })
  })
)

/** The whole Agent Manager: database, then the HTTP server. */
export const AgentManagerLive = HttpRouter.serve(Layer.mergeAll(RpcRoutes, UiRoutes)).pipe(
  Layer.provide(HttpLive),
  Layer.provide(DatabaseLive),
  Layer.provide([AgentManagerConfig.layer, NodeServices.layer])
)
