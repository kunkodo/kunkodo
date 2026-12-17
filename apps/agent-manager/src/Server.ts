import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { rpcSubprotocol } from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createServer } from "node:http"
import type { AgentDriver } from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ClientAccess } from "./ClientAccess.ts"
import {
  ChallengeRoute,
  ConnectionGuard,
  listenAddress,
  SensitiveHeaders
} from "./ConnectionGuard.ts"
import { DatabaseLive } from "./Database.ts"
import { ClaudeDriver } from "./drivers/ClaudeDriver.ts"
import { CodexDriver } from "./drivers/CodexDriver.ts"
import { Git } from "./Git.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { PlaceholderPage } from "./PlaceholderPage.ts"
import { Repositories } from "./Repositories.ts"
import { HideDefects, RpcHandlersLive, ServerRpcs } from "./RpcHandlers.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionManager } from "./SessionManager.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { Shutdown } from "./Shutdown.ts"
import { StoresLive } from "./Stores.ts"
import { Worktrees } from "./Worktrees.ts"

/** The client ↔ Agent Manager RPC group, over WebSocket at `/rpc`. */
const RpcRoutes = RpcServer.layerHttp({
  group: ServerRpcs,
  path: "/rpc",
  // A defect fails its own call, not every other one on the connection.
  disableFatalDefects: true
}).pipe(Layer.provide([RpcHandlersLive, HideDefects.layer, RpcSerialization.layerJson]))

const HttpLive = Layer.unwrap(
  Effect.gen(function* () {
    const { port } = yield* AgentManagerConfig
    return NodeHttpServer.layer(createServer, {
      host: listenAddress,
      port,
      // Clients have this long to close their connections when it stops. The
      // agent processes are ended after that.
      gracefulShutdownTimeout: "2 seconds",
      websocket: {
        // A larger message closes its connection. Reading one blocks every
        // client, and nothing a client sends comes near this.
        maxPayload: 16 * 1024 * 1024,
        // The answer to the subprotocols that a client offers: the RPC's own
        // name, without which Chromium and Node end the connection, and never
        // the one that carries its proof (`ClientAccess.ts` in the protocol).
        handleProtocols: (offered) => (offered.has(rpcSubprotocol) ? rpcSubprotocol : false)
      }
    })
  })
)

const ServicesLive = SessionManager.layer.pipe(
  Layer.provide([SessionCheckouts.layerNoDeps, SessionSettings.layer]),
  Layer.provide(Worktrees.layerNoDeps),
  Layer.provideMerge(Repositories.layerNoDeps),
  Layer.provideMerge(Layer.mergeAll(StoresLive, IdGenerator.layer, ClientAccess.layer)),
  Layer.provide(DatabaseLive)
)

/**
 * The whole Agent Manager, for any agents, git and settings.
 *
 * It takes the port before it opens the database. Starting it twice by
 * mistake then fails at the port, before the second one can recover, and so
 * end, the turns that the first is running. Building `SessionManager` recovers
 * what the last run left; until that is done, the port answers 503.
 *
 * It stops in the reverse order: the connections, then the agent processes,
 * then the database.
 */
export const AgentManagerServer = HttpRouter.serve(
  Layer.mergeAll(ConnectionGuard, RpcRoutes, ChallengeRoute, PlaceholderPage)
).pipe(Layer.provide(ServicesLive), Layer.provideMerge(HttpLive), Layer.provide(SensitiveHeaders))

const driver = <Id>(service: Context.Key<Id, AgentDriver>, layer: Layer.Layer<Id>) =>
  Layer.build(layer).pipe(Effect.map((built) => Context.get(built, service)))

/** One line for each agent this Agent Manager can run. */
const DriversLive = Layer.unwrap(
  Effect.all([
    driver(ClaudeDriver, ClaudeDriver.layer),
    driver(CodexDriver, CodexDriver.layer)
  ]).pipe(Effect.map(AgentDrivers.layer))
)

/**
 * What `main.ts` runs. It also gives `Shutdown`, whose request ends the run
 * (see `main.ts`).
 */
export const AgentManagerLive = AgentManagerServer.pipe(
  Layer.provide([DriversLive, Git.layer]),
  Layer.provideMerge(Shutdown.layer),
  Layer.provide([AgentManagerConfig.layer, NodeServices.layer])
)
