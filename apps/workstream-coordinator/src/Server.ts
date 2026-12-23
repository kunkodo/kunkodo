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
import { FetchHttpClient, HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens } from "./ForgeTokens.ts"
import { Integrations } from "./Integrations.ts"
import { JiraSites } from "./JiraSites.ts"
import { SingleProcess } from "./SingleProcess.ts"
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

// Polling the forges starts once the stores are there, and stops with the server.
const IntegrationsLive = Integrations.layer.pipe(
  Layer.provide([ForgeTokens.layer, ForgeProvider.layer.pipe(Layer.provide(FetchHttpClient.layer))])
)

// The database is locked and migrated before the token is taken. The nonces of
// its challenges are in memory: a proof is good only in the process that
// issued its nonce (`SingleProcess`).
const AccessLive = ClientAccess.layer(
  "workstream-coordinator",
  Effect.map(CoordinatorConfig, ({ dataDir }) => dataDir)
).pipe(
  Layer.provideMerge(
    IntegrationsLive.pipe(
      Layer.provideMerge(StoresLive),
      // One set of Jira sites: the tokens publish it, the stores read it.
      Layer.provideMerge(JiraSites.layer),
      Layer.provideMerge(DatabaseLive)
    )
  )
)

/**
 * Waits to be a Postgres database's only process, takes the port, locks a
 * SQLite one, migrates the database, and then takes the token. The wait comes
 * before the port, so that nobody connects to a process that cannot answer,
 * and one started beside the last takes the port once that one lets go of it.
 */
export const CoordinatorLive = HttpRouter.serve(
  Layer.mergeAll(Guard, ChallengeRoute, PlaceholderPage, RpcRoutes)
).pipe(
  Layer.provide(AccessLive),
  Layer.provide(HttpLive),
  Layer.provide(SensitiveHeaders),
  Layer.provideMerge(Shutdown.layer(serviceName)),
  Layer.provideMerge(SingleProcess.layer),
  Layer.provide([CoordinatorConfig.layer, NodeServices.layer])
)
