import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { ClientCoordinatorRpcs, ManagerCoordinatorRpcs } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createServer } from "node:http"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { ClientRpcHandlersLive, ManagerRpcHandlersLive } from "./RpcHandlers.ts"

/**
 * One WebSocket endpoint per RPC group (decision 0021), each named after
 * the peer on the other side: `/rpc/client` and `/rpc/manager`.
 */
const RpcRoutes = Layer.mergeAll(
  RpcServer.layerHttp({ group: ClientCoordinatorRpcs, path: "/rpc/client" }).pipe(
    Layer.provide(ClientRpcHandlersLive)
  ),
  RpcServer.layerHttp({ group: ManagerCoordinatorRpcs, path: "/rpc/manager" }).pipe(
    Layer.provide(ManagerRpcHandlersLive)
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
