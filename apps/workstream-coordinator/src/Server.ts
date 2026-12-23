import { NodeServices } from "@effect/platform-node"
import {
  ConnectionPrincipal,
  MachineChallengeRoute,
  HideDefects,
  layerHttp,
  placeholderHtml,
  placeholderPage,
  SensitiveHeaders,
  Shutdown
} from "@kunkodo/local-server"
import { Effect, Layer, Option } from "effect"
import { FetchHttpClient, HttpRouter, HttpServerResponse } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"
import { DatabaseLive } from "./Database.ts"
import { ForgeProvider } from "./ForgeProvider.ts"
import { ForgeTokens } from "./ForgeTokens.ts"
import { Integrations } from "./Integrations.ts"
import { JiraSites } from "./JiraSites.ts"
import { SingleProcess } from "./SingleProcess.ts"
import { Access, coordinatorGuard, EnrollmentRoute } from "./TeamAccess.ts"
import { StoresLive } from "./Stores.ts"
import {
  ClientRpcHandlersLive,
  ClientServerRpcs,
  ManagerRpcHandlersLive,
  ManagerServerRpcs
} from "./RpcHandlers.ts"

const serviceName = "Workstream Coordinator"

const ManagerRoute = Layer.unwrap(
  Effect.gen(function* () {
    const serve = yield* RpcServer.toHttpEffectWebsocket(ManagerServerRpcs, {
      disableFatalDefects: true
    })
    return HttpRouter.add(
      "GET",
      "/rpc/manager",
      Effect.gen(function* () {
        // Apply this after route selection, before upgrading the connection.
        const principal = Option.getOrUndefined(yield* Effect.serviceOption(ConnectionPrincipal))
        if (principal?.type !== "local") {
          yield* Effect.logWarning(
            "Refused a connection: the manager route requires a local principal"
          )
          return HttpServerResponse.empty({ status: 403 })
        }
        return yield* serve
      })
    )
  })
).pipe(Layer.provide(ManagerRpcHandlersLive))

const RpcRoutes = Layer.mergeAll(
  RpcServer.layerHttp({
    group: ClientServerRpcs,
    path: "/rpc/client",
    disableFatalDefects: true
  }).pipe(Layer.provide(ClientRpcHandlersLive)),
  ManagerRoute
).pipe(Layer.provide([HideDefects.layer(serviceName), RpcSerialization.layerJson]))

const HttpLive = Layer.unwrap(
  Effect.map(CoordinatorConfig, ({ port, listenHost }) => layerHttp(listenHost, port))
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
const AccessLive = Access.pipe(
  Layer.provideMerge(
    IntegrationsLive.pipe(
      Layer.provideMerge(StoresLive),
      // One set of Jira sites: the tokens publish it, the stores read it.
      Layer.provideMerge(JiraSites.layer),
      Layer.provideMerge(DatabaseLive)
    )
  )
)

/** Takes the port, locks a SQLite database, migrates it, and then takes the token. */
const ServerLive = HttpRouter.serve(
  Layer.mergeAll(
    coordinatorGuard(serviceName),
    MachineChallengeRoute,
    EnrollmentRoute,
    PlaceholderPage,
    RpcRoutes
  )
).pipe(
  Layer.provide(AccessLive),
  Layer.provide(HttpLive),
  Layer.provide(SensitiveHeaders),
  Layer.provideMerge(Shutdown.layer(serviceName))
)

/**
 * How long the server has to close once the lock is lost. A write that waits
 * on the database is never interrupted, and would hold it open for as long as
 * the database does.
 */
const closingTime = 5_000

const exitWithin = (millis: number) =>
  Effect.sync(() => {
    setTimeout(() => process.exit(1), millis).unref()
  })

/**
 * Runs the Coordinator until it is asked to stop. It waits to be a Postgres
 * database's only process before it starts anything else, so that nobody
 * connects to one that cannot answer, and one started beside the last takes
 * the port once that one lets go of it. From then on it is only for as long as
 * it has the lock: whatever it is at, starting or serving, ends when the lock
 * is lost, and it fails, at the latest after `closingTime`. That is why the
 * server is not one of the layers here.
 */
export const runCoordinator = Effect.gen(function* () {
  const { lost } = yield* SingleProcess
  const serving = Effect.gen(function* () {
    const shutdown = yield* Shutdown
    yield* shutdown.requested
  }).pipe(Effect.provide(ServerLive))
  yield* Effect.raceFirst(
    serving,
    Effect.tapError(lost, () => exitWithin(closingTime))
  )
}).pipe(
  Effect.provide(
    SingleProcess.layer.pipe(Layer.provideMerge([CoordinatorConfig.layer, NodeServices.layer]))
  )
)
