import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Context, Effect, Layer } from "effect"
import { HttpRouter, HttpStaticServer } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import type { AgentDriver } from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ConnectionGuard, listenAddress } from "./ConnectionGuard.ts"
import { DatabaseLive } from "./Database.ts"
import { ClaudeDriver } from "./drivers/ClaudeDriver.ts"
import { CodexDriver } from "./drivers/CodexDriver.ts"
import { Git } from "./Git.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { Repositories } from "./Repositories.ts"
import { HideDefects, RpcHandlersLive, ServerRpcs } from "./RpcHandlers.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionManager } from "./SessionManager.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { StoresLive } from "./Stores.ts"
import { Worktrees } from "./Worktrees.ts"

/** The client ↔ Agent Manager RPC group, over WebSocket at `/rpc`. */
const RpcRoutes = RpcServer.layerHttp({
  group: ServerRpcs,
  path: "/rpc",
  // A defect fails its own call, not every other one on the connection.
  disableFatalDefects: true
}).pipe(Layer.provide([RpcHandlersLive, HideDefects.layer, RpcSerialization.layerJson]))

/**
 * The Agent Manager's browser bundle of `packages/ui`, as a single-page app.
 * The build puts it in `dist/public`, next to the server's `dist/server`.
 */
const UiRoutes = HttpStaticServer.layer({
  root: fileURLToPath(new URL("../public", import.meta.url)),
  spa: true
})

const HttpLive = Layer.unwrap(
  Effect.gen(function* () {
    const { port } = yield* AgentManagerConfig
    return NodeHttpServer.layer(createServer, {
      host: listenAddress,
      port,
      // Clients have this long to close their connections when it stops. The
      // agent processes are ended after that.
      gracefulShutdownTimeout: "2 seconds",
      // A larger message closes its connection. Reading one blocks every
      // client, and nothing a client sends comes near this.
      websocket: { maxPayload: 16 * 1024 * 1024 }
    })
  })
)

const ServicesLive = SessionManager.layer.pipe(
  Layer.provide([SessionCheckouts.layerNoDeps, SessionSettings.layer]),
  Layer.provide(Worktrees.layerNoDeps),
  Layer.provideMerge(Repositories.layerNoDeps),
  Layer.provideMerge(Layer.merge(StoresLive, IdGenerator.layer)),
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
  Layer.mergeAll(ConnectionGuard, RpcRoutes, UiRoutes)
).pipe(Layer.provide(ServicesLive), Layer.provideMerge(HttpLive))

const driver = <Id>(service: Context.Key<Id, AgentDriver>, layer: Layer.Layer<Id>) =>
  Layer.build(layer).pipe(Effect.map((built) => Context.get(built, service)))

/** One line for each agent this Agent Manager can run. */
const DriversLive = Layer.unwrap(
  Effect.all([
    driver(ClaudeDriver, ClaudeDriver.layer),
    driver(CodexDriver, CodexDriver.layer)
  ]).pipe(Effect.map(AgentDrivers.layer))
)

export const AgentManagerLive = AgentManagerServer.pipe(
  Layer.provide([DriversLive, Git.layer]),
  Layer.provide([AgentManagerConfig.layer, NodeServices.layer])
)
