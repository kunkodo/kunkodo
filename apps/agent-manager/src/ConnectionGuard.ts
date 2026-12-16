import { Effect, type Types } from "effect"
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { NetAddress } from "effect/net"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"

/**
 * The only address the Agent Manager listens on. Its RPCs start agents that
 * run commands as the user, and nothing asks a client who it is, so there is
 * no setting to widen this. Remote access needs a design of its own.
 */
export const listenAddress = "127.0.0.1"

/** The names a client on this machine may use for it. */
const ownNames = [listenAddress, "localhost"]

const refuse = (what: string, value: string | undefined) =>
  Effect.logWarning(`Refused a connection: its ${what} is ${value ?? "missing"}`).pipe(
    Effect.as(HttpServerResponse.text(`This ${what} may not connect.\n`, { status: 403 }))
  )

/**
 * Decides who may talk to the Agent Manager. It runs before any route, for
 * plain requests and WebSocket upgrades alike, so a refused client never gets
 * a WebSocket and none of its messages is decoded.
 *
 * Listening on loopback keeps other machines out, but not the web pages in the
 * user's browser, which can reach any local port:
 *
 * - **`Origin`.** Browsers let a page of any site open a WebSocket here, and
 *   say which page it is. Only the Agent Manager's own pages may, and those of
 *   the origins in the settings. `null` (a local HTML file, a sandboxed frame)
 *   may not. Every browser sends one with a WebSocket, so a WebSocket without
 *   it is not a page's. A plain request can come from a page without one, so no
 *   plain route may ever change anything.
 * - **`Host`.** A site can point its own domain name at 127.0.0.1 (DNS
 *   rebinding), and its pages then count as the same origin as this server.
 *   The browser still sends the name it used.
 * - **`frame-ancestors`.** Our own page in a frame on another site has our
 *   origin. That site could trick the user into clicking in it.
 *
 * It does not protect against other programs or other users on this machine:
 * they can connect, and send whatever headers they like.
 */
export const ConnectionGuard = HttpRouter.middleware(
  Effect.gen(function* () {
    const { allowedOrigins } = yield* AgentManagerConfig
    const { address } = yield* HttpServer.HttpServer
    if (!NetAddress.isInetAddress(address)) {
      return yield* Effect.die(new Error("The Agent Manager has to listen on a TCP port"))
    }
    // As `URL` writes them: without the port when it is HTTP's own.
    const hosts = new Set(ownNames.map((name) => new URL(`http://${name}:${address.port}`).host))
    const origins = new Set(allowedOrigins)

    return (app: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest
        const { host, origin } = headers
        if (host === undefined || !hosts.has(host.toLowerCase())) return yield* refuse("Host", host)
        // Our own page comes from the host it was loaded from. Our other name is
        // not enough: another program can serve `localhost` on IPv6.
        if (
          origin !== undefined &&
          origin !== `http://${host.toLowerCase()}` &&
          !origins.has(origin)
        ) {
          return yield* refuse("Origin", origin)
        }
        return HttpServerResponse.setHeader(
          yield* app,
          "content-security-policy",
          "frame-ancestors 'none'"
        )
      })
  }),
  { global: true }
)
