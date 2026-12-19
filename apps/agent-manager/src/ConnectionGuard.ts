import {
  AccessNonce,
  challengeParameter,
  challengePath,
  desktopOrigin,
  presentedProof
} from "@kunkodo/protocol"
import { Effect, Layer, Schema, type Types } from "effect"
import {
  Headers,
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import { NetAddress } from "effect/net"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ClientAccess } from "./ClientAccess.ts"
import { contentSecurityPolicy, pagePath } from "./PlaceholderPage.ts"

/**
 * The only address the Agent Manager listens on. Its RPCs start agents that
 * run commands as the user, so there is no setting to widen this. Remote
 * access needs a design of its own.
 */
export const listenAddress = "127.0.0.1"

/** The header in which a client's proof travels, as the name of a subprotocol. */
const proofHeader = "sec-websocket-protocol"

/**
 * The headers that Effect leaves out when it prints a request: its own, and
 * the one with the proof. A proof opens nothing a second time, but it has no
 * business in a log either.
 */
export const SensitiveHeaders = Layer.succeed(Headers.CurrentRedactedNames, [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  proofHeader
])

const refuse = (status: 401 | 403, what: string, problem: string) =>
  Effect.logWarning(`Refused a connection: its ${what} is ${problem}`).pipe(
    Effect.as(HttpServerResponse.text(`This ${what} may not connect.\n`, { status }))
  )

/** What anyone may ask for: the page that says the Agent Manager runs, and a challenge. */
const open = new Set([pagePath, challengePath])
const isOpen = ({ method, url }: HttpServerRequest.HttpServerRequest) =>
  method === "GET" && open.has(url.split("?", 1)[0] ?? "")

const isNonce = Schema.is(AccessNonce)

/**
 * Answers a client's challenge: the first of the two requests by which a
 * client and the Agent Manager show each other that they have the client
 * token (`ClientAccess.ts` in `@kunkodo/protocol`). It needs no proof, and
 * gives nothing away: a proof says nothing of the token to who does not have
 * it. `Host` and `Origin` are checked as for every request.
 *
 * A page asks for it with `fetch`, from another origin than this server's, so
 * the answer names the page's origin, which the guard has let through.
 */
export const ChallengeRoute = Layer.unwrap(
  Effect.gen(function* () {
    const access = yield* ClientAccess
    return HttpRouter.add("GET", challengePath, (request) =>
      Effect.gen(function* () {
        const { host, origin } = request.headers
        const nonces = new URL(request.url, "http://localhost").searchParams.getAll(
          challengeParameter
        )
        const [clientNonce] = nonces
        // The guard has seen to it that the host is this server's own.
        if (host === undefined || nonces.length !== 1 || !isNonce(clientNonce)) {
          return HttpServerResponse.text(
            `A challenge needs one ${challengeParameter} parameter, of 43 characters of base64url.\n`,
            { status: 400 }
          )
        }
        return HttpServerResponse.jsonUnsafe(yield* access.challenge(host, clientNonce), {
          headers: {
            "cache-control": "no-store",
            ...(origin === undefined
              ? {}
              : { "access-control-allow-origin": origin, vary: "Origin" })
          }
        })
      })
    )
  })
)

/**
 * Decides who may talk to the Agent Manager. It runs before any route, for
 * plain requests and WebSocket upgrades alike, so a refused client never gets
 * a WebSocket and none of its messages is decoded.
 *
 * **The token** (client decision 0004) is what keeps others out. Every request
 * has to prove that it comes from a program that has it (`ClientAccess`), in
 * the subprotocols of its WebSocket. The two exceptions are the placeholder
 * page and the challenge that a proof starts from. A route that is added later
 * needs the proof too, unless it is let through here. Nothing downstream sees
 * the header with the proof, and neither it nor the token is ever logged.
 *
 * The other checks stay as a second layer (agent-manager-core 0015). They are
 * about the web pages in the user's browser, which can reach any local port,
 * and would keep out one that had got hold of the token:
 *
 * - **`Origin`.** Browsers let a page of any site open a WebSocket here, and
 *   say which page it is. Only the desktop app's page may, and those of the
 *   origins in the settings. `null` (a local HTML file, a sandboxed frame)
 *   may not. Every browser sends one with a WebSocket, so a WebSocket without
 *   it is not a page's. The Agent Manager's own page has no script and asks
 *   for nothing, so its origin is no exception.
 * - **`Host`.** A site can point its own domain name at 127.0.0.1 (DNS
 *   rebinding). The browser still sends the name it used. The only name that
 *   is taken is the address itself, with the port: not `localhost`, which
 *   another program can serve on IPv6 at the same port, and from there pass a
 *   client's exchange on to this server. A proof covers the address that the
 *   client dialled, so it is no use to one who was dialled by another name.
 * - **`Content-Security-Policy`.** Our page in a frame on another site could
 *   be used to trick the user into clicking in it.
 */
export const ConnectionGuard = HttpRouter.middleware(
  Effect.gen(function* () {
    const { allowedOrigins } = yield* AgentManagerConfig
    const access = yield* ClientAccess
    const { address } = yield* HttpServer.HttpServer
    if (!NetAddress.isInetAddress(address)) {
      return yield* Effect.die(new Error("The Agent Manager has to listen on a TCP port"))
    }
    // As `URL` writes it: without the port when it is HTTP's own.
    const ownHost = new URL(`http://${listenAddress}:${address.port}`).host
    const origins = new Set([desktopOrigin, ...allowedOrigins])

    return (app: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
      Effect.gen(function* () {
        // On whatever is answered: a refusal, and an error of a route's, too.
        yield* HttpEffect.appendPreResponseHandler((_, response) =>
          Effect.succeed(
            HttpServerResponse.setHeader(response, "content-security-policy", contentSecurityPolicy)
          )
        )
        const request = yield* HttpServerRequest.HttpServerRequest
        const { host, origin } = request.headers
        if (host !== ownHost) {
          return yield* refuse(403, "Host", host ?? "missing")
        }
        if (origin !== undefined && !origins.has(origin)) {
          return yield* refuse(403, "Origin", origin)
        }
        if (!isOpen(request)) {
          const presented = presentedProof(request.headers[proofHeader])
          if (presented === undefined) return yield* refuse(401, "proof", "missing")
          const answer = yield* access.admits(ownHost, presented)
          if (answer === "unknown") {
            return yield* refuse(401, "proof", "for no challenge that waits for one")
          }
          if (answer === "wrong") return yield* refuse(401, "proof", "wrong")
        }
        // The routes, and what they log of a request, go without the proof.
        const headers = Headers.remove(request.headers, proofHeader)
        return yield* Effect.provideService(
          app,
          HttpServerRequest.HttpServerRequest,
          request.modify({ headers })
        )
      })
  }),
  { global: true }
)
