import { noForgeWriteFetch } from "./TestForgeWrites.ts"
// Test support for the whole server: everything as it runs, over a real
// WebSocket on a free port, except the agent, which is fake. Only the tests
// import this.
import { NodeServices } from "@effect/platform-node"
import { AgentManagerClient } from "@kunkodo/client"
import { readClientToken } from "@kunkodo/data-directory"
import {
  AccessChallenge,
  accessKey,
  type AccessProofService,
  accessServiceParameter,
  challengeParameter,
  challengePath,
  makeNonce,
  proveClient,
  subprotocolsWith
} from "@kunkodo/protocol"
import { Cause, Effect, Layer, Logger, type Redacted, References, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { type IncomingMessage, request } from "node:http"
import { AgentDrivers } from "../AgentDrivers.ts"
import { AgentManagerConfig } from "../AgentManagerConfig.ts"
import { FakeDriver } from "./FakeDriver.ts"
import { fakeCoordinator } from "./FakeCoordinator.ts"
import { Git } from "../Git.ts"
import { AgentManagerServer } from "../Server.ts"
import { Shutdown } from "@kunkodo/local-server"
import { isolatedGit } from "./TestGit.ts"

/**
 * The server on a data directory. Each call is a new server, with a fake agent
 * of its own. It logs nothing, unless it is given `logged` to add all that it
 * would log to.
 */
export const serverAt = (
  dataDir: string,
  {
    port = 0,
    allowedOrigins = [],
    logged
  }: { port?: number; allowedOrigins?: ReadonlyArray<string>; logged?: Array<string> } = {}
) =>
  AgentManagerServer.pipe(
    Layer.provide(noForgeWriteFetch),
    Layer.provide(fakeCoordinator()),
    Layer.provide(Layer.unwrap(Effect.map(FakeDriver, (driver) => AgentDrivers.layer([driver])))),
    Layer.provideMerge(FakeDriver.layer),
    Layer.provideMerge(Shutdown.layer("Agent Manager")),
    Layer.provideMerge(Git.layerWith(isolatedGit)),
    Layer.provideMerge(
      Layer.succeed(AgentManagerConfig, AgentManagerConfig.of({ port, allowedOrigins, dataDir }))
    ),
    Layer.provideMerge(NodeServices.layer),
    // For the tests, which work out proofs as a client does.
    Layer.provideMerge(Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))),
    Layer.provide(
      logged === undefined
        ? Layer.succeed(References.MinimumLogLevel, "None")
        : Layer.merge(
            Layer.succeed(References.MinimumLogLevel, "All"),
            Logger.layer([
              Logger.make((entry) => {
                // As each of Effect's own loggers would write it, and the
                // cause as any other logger might.
                logged.push(
                  [
                    Logger.formatJson.log(entry),
                    Logger.formatLogFmt.log(entry),
                    JSON.stringify(entry.cause),
                    Cause.pretty(entry.cause)
                  ].join(" ")
                )
              })
            ])
          )
    )
  )

export const serverAddress = Effect.gen(function* () {
  const { address } = yield* HttpServer.HttpServer
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("Expected a TCP port")
  return { ip: NetAddress.formatIp(address.address), port: address.port }
})

/** The server's client token, read from its data directory as a client reads it. */
export const clientToken = Effect.gen(function* () {
  const { dataDir } = yield* AgentManagerConfig
  return yield* readClientToken(dataDir)
})

/** Connects the clients' own package to the server, until the scope closes. */
export const connect = Effect.fn("connect")(function* () {
  const { port } = yield* serverAddress
  const token = yield* clientToken
  const context = yield* Layer.build(
    AgentManagerClient.layer({ url: `ws://127.0.0.1:${port}/rpc`, token })
  )
  return yield* AgentManagerClient.pipe(Effect.provide(context))
})

/**
 * Asks the server for a challenge, with any nonce and headers, and returns
 * its answer as it is.
 */
export const challengeOf = Effect.fn("challengeOf")(function* (
  query: string,
  headers: Record<string, string> = {}
) {
  const { port } = yield* serverAddress
  const response = yield* Effect.tryPromise(() =>
    fetch(`http://127.0.0.1:${port}${challengePath}${query}`, { headers })
  )
  const body = yield* Effect.tryPromise(() => response.text())
  return { status: response.status, headers: response.headers, body }
})

/**
 * Goes through the first half of what a client does to connect, with the
 * server's token or the one given: it asks for a challenge, and works out the
 * proof for it. The test decides what to open a WebSocket with.
 */
export const proofFor = Effect.fn("proofFor")(function* (
  token?: Redacted.Redacted<string>,
  proofService: AccessProofService = "agent-manager",
  legacyChallenge = false
) {
  const { port } = yield* serverAddress
  const authority = `127.0.0.1:${port}`
  const clientNonce = yield* makeNonce
  const serviceQuery = legacyChallenge ? "" : `&${accessServiceParameter}=agent-manager`
  const { body } = yield* challengeOf(`?${challengeParameter}=${clientNonce}${serviceQuery}`)
  const challenge = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccessChallenge))(body)
  const key = yield* accessKey(token ?? (yield* clientToken))
  const proof = yield* proveClient(proofService, key, { authority, serverNonce: challenge.nonce })
  return {
    authority,
    clientNonce,
    challenge,
    key,
    proof,
    subprotocols: subprotocolsWith(challenge.nonce, proof)
  }
})

const isReset = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ECONNRESET"

const handshake = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13"
}

interface RequestOptions {
  readonly headers?: Record<string, string>
  readonly method?: string
  readonly path?: string
  readonly webSocket?: boolean
  /** Set to false to send no `Host`, which Node otherwise adds. */
  readonly setHost?: boolean
  /**
   * The subprotocols to offer. By default those of a client that has the
   * token and has just asked for a challenge, so that a test of another check
   * does not stop at this one.
   */
  readonly subprotocols?: ReadonlyArray<string>
}

/**
 * Sends a request with exactly these headers, which a browser's own API does
 * not allow, and returns the status, 101 when a WebSocket was opened, the
 * subprotocol that the server answered with, and the policy for its content.
 */
export const answerTo = Effect.fn("answerTo")(function* (options: RequestOptions) {
  const { headers = {}, method = "GET", path = "/rpc", webSocket = true, setHost = true } = options
  const { port } = yield* serverAddress
  const subprotocols = options.subprotocols ?? (yield* proofFor()).subprotocols
  const offered =
    subprotocols.length === 0 ? {} : { "sec-websocket-protocol": subprotocols.join(", ") }
  return yield* Effect.tryPromise(
    (signal) =>
      new Promise<{
        status: number | undefined
        subprotocol: string | undefined
        policy: string | undefined
      }>((resolve, reject) => {
        const answer = (response: IncomingMessage) =>
          resolve({
            status: response.statusCode,
            subprotocol: response.headers["sec-websocket-protocol"],
            policy: [response.headers["content-security-policy"]].flat()[0]
          })
        request({
          host: "127.0.0.1",
          port,
          method,
          path,
          signal,
          setHost,
          headers: { ...(webSocket ? handshake : {}), ...offered, ...headers }
        })
          .on("upgrade", (response, socket) => {
            socket.destroy()
            answer(response)
          })
          .on("response", (response) => {
            response.resume()
            answer(response)
          })
          .on("error", reject)
          .end()
      })
  ).pipe(
    // The server closes a refused upgrade at once, and the reset can overtake
    // the 403. It cannot overtake a 101, so asking again hides nothing.
    Effect.retry({ times: 10, while: ({ cause }) => isReset(cause) })
  )
})

/** The status alone. */
export const statusOf = (options: RequestOptions) =>
  answerTo(options).pipe(Effect.map(({ status }) => status))
