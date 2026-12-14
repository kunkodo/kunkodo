import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { AgentManagerCoordinatorRpcs, CoordinatorRpcs } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createServer } from "node:http"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { AgentManagerRpcHandlersLive, ClientRpcHandlersLive } from "./RpcHandlers.ts"

/** One WebSocket endpoint per RPC group (decision 0021). */
const RpcRoutes = Layer.mergeAll(
  RpcServer.layerHttp({ group: CoordinatorRpcs, path: "/rpc/client" }).pipe(
    Layer.provide(ClientRpcHandlersLive)
  ),
  RpcServer.layerHttp({ group: AgentManagerCoordinatorRpcs, path: "/rpc/agent-manager" }).pipe(
    Layer.provide(AgentManagerRpcHandlersLive)
  )
).pipe(Layer.provide(RpcSerialization.layerJson))

const HttpLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* CoordinatorConfig
    return NodeHttpServer.layer(createServer, { port: config.port })
  })
)

/** The whole Coordinator: database, then the HTTP server. */
export const CoordinatorLive = HttpRouter.serve(RpcRoutes).pipe(
  Layer.provide(HttpLive),
  Layer.provide(DatabaseLive),
  Layer.provide([CoordinatorConfig.layer, NodeServices.layer])
)
