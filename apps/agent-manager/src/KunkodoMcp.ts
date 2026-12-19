import { agentTokenHeader, listenAddress } from "@kunkodo/local-server"
import { Context, Effect, Layer, Option } from "effect"
import { McpProtocol, McpServer } from "effect/ai"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { NetAddress } from "effect/net"
import packageJson from "../package.json" with { type: "json" }
import { eventTrustRule, kunkodoInstructions, kunkodoServer, mcpPath } from "./AgentMcp.ts"
import { KunkodoTools, KunkodoToolsLive, KunkodoToolVisibility, McpCaller } from "./KunkodoTools.ts"
import { McpTokens } from "./McpTokens.ts"

// Kunkodo's MCP server, for the agents of the sessions that this Agent Manager
// runs (workstream-coordinator-core 0003, 0017).

/** Where an agent of this Agent Manager reaches the MCP server. */
export class McpEndpoint extends Context.Service<McpEndpoint, { readonly url: string }>()(
  "kunkodo/agent-manager/McpEndpoint"
) {
  /** On the port that the server listens on: what agents dial, with no name. */
  static readonly layer = Layer.effect(
    McpEndpoint,
    Effect.gen(function* () {
      const { address } = yield* HttpServer.HttpServer
      if (!NetAddress.isInetAddress(address)) {
        return yield* Effect.die(new Error("The Agent Manager has to listen on a TCP port"))
      }
      return McpEndpoint.of({ url: `http://${listenAddress}:${address.port}${mcpPath}` })
    })
  )
}

const refused = (problem: string) =>
  Effect.logWarning(`Refused an MCP request: its agent token is ${problem}`).pipe(
    Effect.as(
      HttpServerResponse.text("This agent token opens nothing here.\n", {
        // As the guard refuses a missing one: an MCP client takes a 401 as the
        // start of an OAuth login.
        status: 403
      })
    )
  )

/**
 * Knows the session of every request by the token in its header, before the
 * MCP server reads it, and refuses one whose token belongs to no open
 * session. Never by `Mcp-Session-Id`, which only says which MCP session of a
 * client it is, and which Claude's protocol does not have at all.
 */
const Caller = HttpRouter.middleware<{ provides: McpCaller }>()(
  Effect.gen(function* () {
    const tokens = yield* McpTokens
    return (app) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const token = request.headers[agentTokenHeader]
        // The guard refuses a request without one before it gets here.
        if (token === undefined || token === "") return yield* refused("missing")
        const caller = yield* tokens
          .callerOf(token)
          .pipe(Effect.catchTag("StoreError", () => Effect.succeed(undefined)))
        if (caller === undefined) {
          return HttpServerResponse.text("The Agent Manager could not check the token.\n", {
            status: 503
          })
        }
        if (Option.isNone(caller)) return yield* refused("for no open session")
        return yield* Effect.provideService(app, McpCaller, McpCaller.of(caller.value))
      })
  })
)

/**
 * The MCP server on the Agent Manager's port, at `/mcp`. The guard lets an
 * agent's request through without the client's proof and refuses any request
 * from a web page (`agentRoutes`); `Caller` checks the token.
 *
 * It offers the protocol versions of both agents: Claude Code takes
 * 2026-07-28, which has no sessions, and Codex 2025-06-18 (agent-manager-core
 * 0016). 2025-11-25 is for the next Codex. Its instructions are the
 * recording policy, which the Codex driver gives Codex itself (0028).
 */
export const KunkodoMcpRoutes = McpServer.layerHttp({
  name: kunkodoServer,
  version: packageJson.version,
  instructions: `${kunkodoInstructions}\n\n${eventTrustRule}`,
  path: mcpPath,
  protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18],
  registrations: McpServer.toolkit(KunkodoTools).pipe(
    Layer.provide(KunkodoToolVisibility.layer),
    Layer.provide(KunkodoToolsLive)
  )
}).pipe(Layer.provide(Caller.layer))
