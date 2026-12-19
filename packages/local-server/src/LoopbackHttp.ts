import { NodeHttpServer } from "@effect/platform-node"
import { rpcSubprotocol } from "@kunkodo/protocol"
import { createServer } from "node:http"

/** Both services listen here, with no setting that widens access. */
export const listenAddress = "127.0.0.1"

export const layerLoopbackHttp = (port: number) =>
  NodeHttpServer.layer(createServer, {
    host: listenAddress,
    port,
    // Give clients this long to close their connections at shutdown.
    gracefulShutdownTimeout: "2 seconds",
    websocket: {
      // Reading a large message can block every client.
      maxPayload: 16 * 1024 * 1024,
      // The proof travels in a second offer. Only the RPC name goes back.
      handleProtocols: (offered) => (offered.has(rpcSubprotocol) ? rpcSubprotocol : false)
    }
  })
