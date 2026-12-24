import { ForgeWriteHttp, ForgeWriteFetch } from "./ForgeWriteHttp.ts"
import { ForgeAccountReports } from "./ForgeAccountReports.ts"
import { ForgeWriteTokens } from "./ForgeWriteTokens.ts"
import { WorkflowManager } from "./WorkflowManager.ts"
import { NodeServices } from "@effect/platform-node"
import {
  ChallengeRoute,
  ClientAccess,
  connectionGuard,
  HideDefects,
  layerLoopbackHttp,
  SensitiveHeaders,
  Shutdown
} from "@kunkodo/local-server"
import { Context, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import type { AgentDriver } from "./AgentDriver.ts"
import { AgentDrivers } from "./AgentDrivers.ts"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { Checker } from "./Checker.ts"
import { CoordinatorConnection } from "./CoordinatorConnection.ts"
import { DatabaseLive } from "./Database.ts"
import { PointersLive } from "./Pointers.ts"
import { EvidenceLive } from "./Evidence.ts"
import { ClaudeDriver } from "./drivers/ClaudeDriver.ts"
import { CodexDriver } from "./drivers/CodexDriver.ts"
import { Git } from "./Git.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { mcpPath } from "./AgentMcp.ts"
import { KunkodoMcpRoutes, McpEndpoint } from "./KunkodoMcp.ts"
import { PlaceholderPage } from "./PlaceholderPage.ts"
import { Repositories } from "./Repositories.ts"
import { RpcHandlersLive, ServerRpcs } from "./RpcHandlers.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import { SessionManager } from "./SessionManager.ts"
import { SessionSettings } from "./SessionSettings.ts"
import { Snapshots } from "./Snapshots.ts"
import { StoresLive } from "./Stores.ts"
import { TranscriptUploadLive } from "./TranscriptUpload.ts"
import { Worktrees } from "./Worktrees.ts"

/** The client ↔ Agent Manager RPC group, over WebSocket at `/rpc`. */
const RpcRoutes = RpcServer.layerHttp({
  group: ServerRpcs,
  path: "/rpc",
  // A defect fails its own call, not every other one on the connection.
  disableFatalDefects: true
}).pipe(
  Layer.provide([RpcHandlersLive, HideDefects.layer("Agent Manager"), RpcSerialization.layerJson])
)

const HttpLive = Layer.unwrap(Effect.map(AgentManagerConfig, ({ port }) => layerLoopbackHttp(port)))

const Guard = Layer.unwrap(
  Effect.map(AgentManagerConfig, ({ allowedOrigins }) =>
    // The agents' MCP server checks a token of its own (`KunkodoMcp.ts`).
    connectionGuard("Agent Manager", allowedOrigins, [mcpPath])
  )
)

const ServicesLive = Checker.layer.pipe(
  Layer.merge(WorkflowManager.layer),
  Layer.provideMerge(SessionManager.layer),
  Layer.merge(EvidenceLive),
  Layer.merge(PointersLive),
  Layer.merge(TranscriptUploadLive),
  Layer.merge(ForgeAccountReports),
  Layer.provideMerge(Snapshots.layerNoDeps),
  Layer.provide([SessionCheckouts.layerNoDeps, SessionSettings.layer]),
  Layer.provide(Worktrees.layerNoDeps),
  Layer.provideMerge(Repositories.layerNoDeps),
  Layer.provideMerge(
    Layer.mergeAll(
      StoresLive,
      IdGenerator.layer,
      McpEndpoint.layer,
      ClientAccess.layer(
        "agent-manager",
        Effect.map(AgentManagerConfig, ({ dataDir }) => dataDir)
      )
    )
  ),
  Layer.provideMerge(ForgeWriteTokens.layer),
  Layer.provide(ForgeWriteHttp.layer),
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
  Layer.mergeAll(Guard, RpcRoutes, KunkodoMcpRoutes, ChallengeRoute, PlaceholderPage)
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
  Layer.provide([DriversLive, Git.layer, CoordinatorConnection.layer, ForgeWriteFetch.layer]),
  Layer.provideMerge(Shutdown.layer("Agent Manager")),
  Layer.provide([AgentManagerConfig.layer, NodeServices.layer])
)
