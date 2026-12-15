// Test support for the whole server: everything as it runs, over a real
// WebSocket on a free port, except the agent, which is fake. Only the tests
// import this.
import { NodeServices } from "@effect/platform-node"
import { AgentManagerClient } from "@kunkodo/client"
import { Effect, Layer, References } from "effect"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { request } from "node:http"
import { AgentDrivers } from "../AgentDrivers.ts"
import { AgentManagerConfig } from "../AgentManagerConfig.ts"
import { FakeDriver } from "./FakeDriver.ts"
import { Git } from "../Git.ts"
import { AgentManagerServer } from "../Server.ts"
import { isolatedGit } from "./TestGit.ts"

/** The server on a data directory. Each call is a new server, with a fake agent of its own. */
export const serverAt = (
  dataDir: string,
  { port = 0, allowedOrigins = [] }: { port?: number; allowedOrigins?: ReadonlyArray<string> } = {}
) =>
  AgentManagerServer.pipe(
    Layer.provide(Layer.unwrap(Effect.map(FakeDriver, (driver) => AgentDrivers.layer([driver])))),
    Layer.provideMerge(FakeDriver.layer),
    Layer.provideMerge(Git.layerWith(isolatedGit)),
    Layer.provide(
      Layer.succeed(AgentManagerConfig, AgentManagerConfig.of({ port, allowedOrigins, dataDir }))
    ),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, "None"))
  )

export const serverAddress = Effect.gen(function* () {
  const { address } = yield* HttpServer.HttpServer
  if (!NetAddress.isInetAddress(address)) return yield* Effect.die("Expected a TCP port")
  return { ip: NetAddress.formatIp(address.address), port: address.port }
})

/** Connects the clients' own package to the server, until the scope closes. */
export const connect = Effect.fn("connect")(function* (host: string = "127.0.0.1") {
  const { port } = yield* serverAddress
  const context = yield* Layer.build(AgentManagerClient.layer(`ws://${host}:${port}/rpc`))
  return yield* AgentManagerClient.pipe(Effect.provide(context))
})

const isReset = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ECONNRESET"

const handshake = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13"
}

/**
 * Sends a request with exactly these headers, which a browser's own API does
 * not allow, and returns the status: 101 when a WebSocket was opened.
 */
export const statusOf = Effect.fn("statusOf")(function* (options: {
  readonly headers?: Record<string, string>
  readonly path?: string
  readonly webSocket?: boolean
  /** Set to false to send no `Host`, which Node otherwise adds. */
  readonly setHost?: boolean
}) {
  const { headers = {}, path = "/rpc", webSocket = true, setHost = true } = options
  const { port } = yield* serverAddress
  return yield* Effect.tryPromise(
    (signal) =>
      new Promise<number | undefined>((resolve, reject) => {
        request({
          host: "127.0.0.1",
          port,
          path,
          signal,
          setHost,
          headers: { ...(webSocket ? handshake : {}), ...headers }
        })
          .on("upgrade", (response, socket) => {
            socket.destroy()
            resolve(response.statusCode)
          })
          .on("response", (response) => {
            response.resume()
            resolve(response.statusCode)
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
