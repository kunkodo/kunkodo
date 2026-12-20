import { NodeServices } from "@effect/platform-node"
import {
  ChallengeRoute,
  ClientAccess,
  connectionGuard,
  HideDefects,
  layerLoopbackHttp,
  placeholderHtml,
  placeholderPage,
  SensitiveHeaders,
  Shutdown
} from "@kunkodo/local-server"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { StoresLive } from "./Stores.ts"
import {
  ClientRpcHandlersLive,
  ClientServerRpcs,
  ManagerRpcHandlersLive,
  ManagerServerRpcs
} from "./RpcHandlers.ts"

const serviceName = "Workstream Coordinator"

const RpcRoutes = Layer.mergeAll(
  RpcServer.layerHttp({
    group: ClientServerRpcs,
    path: "/rpc/client",
    disableFatalDefects: true
  }).pipe(Layer.provide(ClientRpcHandlersLive)),
  RpcServer.layerHttp({
    group: ManagerServerRpcs,
    path: "/rpc/manager",
    disableFatalDefects: true
  }).pipe(Layer.provide(ManagerRpcHandlersLive))
).pipe(Layer.provide([HideDefects.layer(serviceName), RpcSerialization.layerJson]))

const HttpLive = Layer.unwrap(Effect.map(CoordinatorConfig, ({ port }) => layerLoopbackHttp(port)))

const Guard = Layer.unwrap(
  Effect.map(CoordinatorConfig, ({ allowedOrigins }) =>
    connectionGuard(serviceName, allowedOrigins)
  )
)

const PlaceholderPage = placeholderPage(
  placeholderHtml(serviceName, "Open the Kunkodo desktop app to work with your workstreams.")
)

// The database is locked and migrated before the token is taken.
const AccessLive = ClientAccess.layer(
  "workstream-coordinator",
  Effect.map(CoordinatorConfig, ({ dataDir }) => dataDir)
).pipe(Layer.provideMerge(StoresLive.pipe(Layer.provideMerge(DatabaseLive))))

/** Takes the port, locks and migrates the database, and then takes the token. */
export const CoordinatorLive = HttpRouter.serve(
  Layer.mergeAll(Guard, ChallengeRoute, PlaceholderPage, RpcRoutes)
).pipe(
  Layer.provide(AccessLive),
  Layer.provide(HttpLive),
  Layer.provide(SensitiveHeaders),
  Layer.provideMerge(Shutdown.layer(serviceName)),
  Layer.provide([CoordinatorConfig.layer, NodeServices.layer])
)
