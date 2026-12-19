// An MCP server with no tools, for the live tests of the drivers, which run an
// agent without an Agent Manager: the agent is given it in place of the
// Agent Manager's, so that it connects as it does in a session.
import { NodeHttpServer } from "@effect/platform-node"
import { Context, Effect, Layer, Redacted } from "effect"
import { McpProtocol, McpServer } from "effect/ai"
import { HttpRouter, HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { createServer } from "node:http"
import { type KunkodoEndpoint, mcpPath } from "../../src/AgentMcp.ts"

/** Serves it until the scope closes, on a port of its own. */
export const emptyKunkodo = Effect.gen(function* () {
  const served = yield* Layer.build(
    HttpRouter.serve(
      McpServer.layerHttp({
        name: "kunkodo",
        version: "0.0.0",
        path: mcpPath,
        protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18]
      })
    ).pipe(Layer.provideMerge(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })))
  )
  const { address } = Context.get(served, HttpServer.HttpServer)
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("Expected a TCP port")
  return {
    url: `http://127.0.0.1:${address.port}${mcpPath}`,
    token: Redacted.make("live-test")
  } satisfies KunkodoEndpoint
})
