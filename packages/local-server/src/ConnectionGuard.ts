import {
  AccessNonce,
  accessServiceParameter,
  challengeParameter,
  challengePath,
  desktopOrigin,
  enrollmentPath,
  MachineId,
  machineParameter,
  machineRefusedHeader,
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
import {
  ConnectionPrincipal,
  type MachinePrincipal,
  type Principal
} from "./ConnectionPrincipal.ts"
import { ClientAccess } from "./ClientAccess.ts"
import { listenAddress } from "./LoopbackHttp.ts"
import { contentSecurityPolicy, pagePath } from "./PlaceholderPage.ts"

/**
 * A web origin as a browser writes it, with a scheme and host. A local file
 * or an opaque origin cannot identify the page asking.
 */
export const AllowedOrigin = Schema.String.check(
  Schema.isPattern(/^(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s/A-Z]+$/, {
    expected: "an origin such as https://client.example, without a path, and not null or file://"
  })
)

/** The header in which a client's proof travels, as the name of a subprotocol. */
const proofHeader = "sec-websocket-protocol"

/**
 * The header in which an agent sends the token of its session to an agent
 * route. Agents cannot make the client's proof: they send a static header,
 * which the route checks itself (workstream-coordinator-core 0017).
 */
export const agentTokenHeader = "x-kunkodo-agent-token"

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
  proofHeader,
  agentTokenHeader
])

const refuse = (status: 401 | 403, what: string, problem: string) =>
  Effect.logWarning(`Refused a connection: its ${what} is ${problem}`).pipe(
    Effect.as(HttpServerResponse.text(`This ${what} may not connect.\n`, { status }))
  )

/** The machine may well be enrolled: this says to try again, and nothing of it. */
export const machineUnavailable = HttpServerResponse.text(
  "This machine's enrolment cannot be checked now. Try again.\n",
  { status: 503 }
)

/** What anyone may ask for: the placeholder page and a challenge. */
const open = new Set([pagePath, challengePath])
const pathOf = ({ url }: HttpServerRequest.HttpServerRequest) => url.split("?", 1)[0] ?? ""
const isOpen = (request: HttpServerRequest.HttpServerRequest) =>
  request.method === "GET" && open.has(pathOf(request))

const isNonce = Schema.is(AccessNonce)

/**
 * Answers a client's challenge: the first of the two requests by which a
 * client and the server show each other that they have the client
 * token (`ClientAccess.ts` in `@kunkodo/protocol`). It needs no proof, and
 * gives nothing away: a proof says nothing of the token to who does not have
 * it. `Host` and `Origin` are checked as for every request.
 *
 * A page asks for it with `fetch`, from another origin than this server's, so
 * the answer names the page's origin, which the guard has let through.
 */
const challengeRoute = (machines: boolean) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const access = yield* ClientAccess
      return HttpRouter.add("GET", challengePath, (request) =>
        Effect.gen(function* () {
          const { host, origin } = request.headers
          const query = new URL(request.url, "http://127.0.0.1").searchParams
          const nonces = query.getAll(challengeParameter)
          const [clientNonce] = nonces
          // The guard has seen to it that the host is this server's own.
          if (host === undefined || nonces.length !== 1 || !isNonce(clientNonce)) {
            return HttpServerResponse.text(
              `A challenge needs one ${challengeParameter} parameter, of 43 characters of base64url.\n`,
              { status: 400 }
            )
          }
          // The Agent Manager 0.1 client sent only its nonce. The server chooses
          // its own proof label, regardless of the service named in the query.
          const legacy = !query.has(accessServiceParameter)
          const machineIds = machines ? query.getAll(machineParameter) : []
          const [machineId] = machineIds
          const answer =
            machineIds.length === 0
              ? yield* access.challenge(host, clientNonce, legacy)
              : machineIds.length === 1 && Schema.is(MachineId)(machineId)
                ? yield* access.machineChallenge(host, clientNonce, machineId)
                : undefined
          const headers = {
            "cache-control": "no-store",
            ...(origin === undefined
              ? {}
              : { "access-control-allow-origin": origin, vary: "Origin" })
          }
          if (answer === undefined) {
            const response = yield* refuse(401, "machine", "unenrolled or revoked")
            return HttpServerResponse.setHeaders(response, {
              ...headers,
              [machineRefusedHeader]: "1",
              "access-control-expose-headers": machineRefusedHeader
            })
          }
          if (answer === "unavailable")
            return HttpServerResponse.setHeaders(machineUnavailable, headers)
          return HttpServerResponse.jsonUnsafe(answer, { headers })
        })
      )
    })
  )

export const ChallengeRoute = challengeRoute(false)
export const MachineChallengeRoute = challengeRoute(true)

export interface TeamGuard {
  readonly publicAddresses: ReadonlyArray<string>
  readonly track: (
    principal: MachinePrincipal,
    request: HttpServerRequest.HttpServerRequest,
    app: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>
}

/**
 * Decides who may talk to the service. It runs before any route, for
 * plain requests and WebSocket upgrades alike, so a refused client never gets
 * a WebSocket and none of its messages is decoded.
 *
 * **The token** (client decision 0004) is what keeps others out. Every request
 * has to prove that it comes from a program that has it (`ClientAccess`), in
 * the subprotocols of its WebSocket. The two exceptions are the placeholder
 * page and the challenge that a proof starts from. A team Coordinator also
 * accepts enrolment before proof. Nothing downstream sees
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
 *   it is not a page's. The service's own page has no script and asks
 *   for nothing, so its origin is no exception.
 * - **`Host`.** A site can point its own domain name at 127.0.0.1 (DNS
 *   rebinding). The browser still sends the name it used. The only name that
 *   is taken is the address itself, with the port: not `localhost`, which
 *   another program can serve on IPv6 at the same port, and from there pass a
 *   client's exchange on to this server. The Coordinator can also allow
 *   explicitly configured authorities. A proof covers the authority dialled.
 * - **`Content-Security-Policy`.** Our page in a frame on another site could
 *   be used to trick the user into clicking in it.
 *
 * **Agent routes** (`agentRoutes`, workstream-coordinator-core 0017) are for
 * the agents that the service runs, which cannot make the proof. They need
 * none here: the route checks the token of the agent's session, which comes
 * in `agentTokenHeader`. A request without that header is refused here, and
 * so is any request with an `Origin`: no web page has a reason to call an
 * agent route, whatever origins the settings allow. The `Host` check stays.
 */
export const connectionGuard = (
  serviceName: string,
  allowedOrigins: ReadonlyArray<string>,
  agentRoutes: ReadonlyArray<string> = [],
  team?: TeamGuard
) =>
  HttpRouter.middleware(
    Effect.gen(function* () {
      const access = yield* ClientAccess
      const { address } = yield* HttpServer.HttpServer
      if (!NetAddress.isInetAddress(address)) {
        return yield* Effect.die(new Error(`The ${serviceName} has to listen on a TCP port`))
      }
      // As `URL` writes it: without the port when it is HTTP's own.
      const ownHost = new URL(`http://${listenAddress}:${address.port}`).host
      const hosts = new Set([ownHost, ...(team?.publicAddresses ?? [])])
      const origins = new Set([desktopOrigin, ...allowedOrigins.filter(Schema.is(AllowedOrigin))])
      const forAgents = new Set(agentRoutes)

      return (app: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>) =>
        Effect.gen(function* () {
          // On whatever is answered: a refusal, and an error of a route's, too.
          yield* HttpEffect.appendPreResponseHandler((_, response) =>
            Effect.succeed(
              HttpServerResponse.setHeader(
                response,
                "content-security-policy",
                contentSecurityPolicy
              )
            )
          )
          const request = yield* HttpServerRequest.HttpServerRequest
          const { host, origin } = request.headers
          if (host === undefined || !hosts.has(host)) {
            return yield* refuse(403, "Host", host ?? "missing")
          }
          const agentRoute = forAgents.has(pathOf(request))
          if (origin !== undefined && (agentRoute || !origins.has(origin))) {
            return yield* refuse(403, "Origin", origin)
          }
          let principal: Principal | undefined
          const enrolling =
            team !== undefined && request.method === "POST" && pathOf(request) === enrollmentPath
          if (agentRoute) {
            // 403 rather than 401: an MCP client takes a 401 as the start of
            // an OAuth login, which no agent of ours can do.
            if (request.headers[agentTokenHeader] === undefined) {
              return yield* refuse(403, "agent token", "missing")
            }
          } else if (!isOpen(request) && !enrolling) {
            const presented = presentedProof(request.headers[proofHeader])
            if (presented === undefined) return yield* refuse(401, "proof", "missing")
            const answer = yield* access.admits(host, presented)
            if (answer === "unknown") {
              return yield* refuse(401, "proof", "for no challenge that waits for one")
            }
            if (answer === "wrong") return yield* refuse(401, "proof", "wrong")
            if (answer === "unavailable") return machineUnavailable
            principal = answer === "admitted" ? { type: "local" } : answer
          }
          // The routes, and what they log of a request, go without the proof.
          const headers = Headers.remove(request.headers, proofHeader)
          const route = Effect.provideService(
            app,
            HttpServerRequest.HttpServerRequest,
            request.modify({ headers })
          )
          if (principal === undefined) return yield* route
          const authenticated = Effect.provideService(route, ConnectionPrincipal, principal)
          return yield* principal.type === "machine" && team !== undefined
            ? team.track(principal, request, authenticated)
            : authenticated
        })
    }),
    { global: true }
  )
