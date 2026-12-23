import { NodeFileSystem } from "@effect/platform-node"
import { readClientToken } from "@kunkodo/data-directory"
import {
  AccessChallenge,
  type AccessProofService,
  type Enrollment,
  enrollmentPath,
  MachineCredential,
  type MachineId,
  accessKey,
  challengeUrl,
  makeNonce,
  proveClient,
  subprotocolsWith,
  verifyServer
} from "@kunkodo/protocol"
import { Effect, FileSystem, Layer, type Redacted, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { spawn } from "node:child_process"
import { type IncomingMessage, request } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const program = fileURLToPath(new URL("../../dist/main.js", import.meta.url))
export const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

export const tempRoot = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "kunkodo-coordinator-e2e-" })),
  Effect.provide(NodeFileSystem.layer)
)

const launch = Effect.fnUntraced(function* (
  root: string,
  port: number,
  origins: string,
  environment: Readonly<Record<string, string>>
) {
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = spawn(process.execPath, [program], {
        cwd: root,
        env: {
          ...process.env,
          // Never the engineer's own: a test names its database, or has none.
          KUNKODO_COORDINATOR_DATABASE_URL: undefined,
          KUNKODO_COORDINATOR_LISTEN_HOST: undefined,
          KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: undefined,
          KUNKODO_DATA_DIR: root,
          KUNKODO_COORDINATOR_PORT: String(port),
          KUNKODO_COORDINATOR_ALLOWED_ORIGINS: origins,
          ...environment
        },
        stdio: ["ignore", "pipe", "pipe"]
      })
      let output = ""
      let running = true
      child.stdout.on("data", (bytes: Buffer) => (output += bytes.toString()))
      child.stderr.on("data", (bytes: Buffer) => (output += bytes.toString()))
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.on("error", (error) => (output += error.message))
          child.on("close", (code, signal) => {
            running = false
            resolve({ code, signal })
          })
        }
      )
      return { child, closed, log: () => output, running: () => running }
    }),
    ({ child, closed }) =>
      Effect.promise(() => {
        child.kill("SIGKILL")
        return closed
      })
  )
  return {
    port,
    directory: join(root, "workstream-coordinator"),
    log: server.log,
    exited: Effect.promise(() => server.closed),
    running: () => server.child.exitCode === null && server.child.signalCode === null
  }
})

export class StartupFailed extends Schema.TaggedError<
  StartupFailed,
  { readonly brand: unique symbol }
>()("StartupFailed", {
  code: Schema.NullOr(Schema.Int),
  output: Schema.String
}) {}

/**
 * Waits for the built server to announce that it is serving, or for it to
 * exit. `environment` adds to the server's, such as its forges' loopback
 * origins.
 */
export const start = Effect.fn("start")(function* (
  root: string,
  origins = "",
  environment: Readonly<Record<string, string>> = {}
) {
  while (true) {
    const server = yield* launch(
      root,
      10_000 + Math.floor(Math.random() * 20_000),
      origins,
      environment
    )
    while (server.running()) {
      if (server.log().includes("Listening on")) return server
      yield* Effect.sleep("25 millis")
    }
    const { code } = yield* server.exited
    const output = server.log()
    if (!output.includes("EADDRINUSE")) return yield* new StartupFailed({ code, output })
  }
})

export type BuiltServer = Effect.Success<ReturnType<typeof start>>
export const urlOf = ({ port }: BuiltServer, path = "/rpc/client") =>
  `ws://127.0.0.1:${port}${path}`
export const tokenOf = ({ directory }: BuiltServer) =>
  readClientToken(directory).pipe(Effect.provide(NodeFileSystem.layer))

/** Asks the real server for a nonce, then makes a proof for the selected service and token. */
export const proofFor = Effect.fn("proofFor")(function* (
  server: BuiltServer,
  token: Redacted.Redacted<string>,
  proofService: AccessProofService = "workstream-coordinator",
  machineId?: MachineId,
  host?: string
) {
  const url = urlOf(server)
  const clientNonce = yield* makeNonce
  const challenge = new URL(challengeUrl("workstream-coordinator", url, clientNonce, machineId))
  const authority = host ?? challenge.host
  const reply = yield* requestTo(
    server,
    undefined,
    { host: authority },
    challenge.pathname + challenge.search
  )
  const { nonce: serverNonce, proof: serverProof } = yield* Schema.decodeEffect(
    Schema.fromJsonString(AccessChallenge)
  )(reply.body)
  const key = yield* accessKey(token)
  if (
    proofService === "workstream-coordinator" &&
    !(yield* verifyServer(
      proofService,
      key,
      {
        authority,
        clientNonce,
        serverNonce
      },
      serverProof
    ))
  ) {
    return yield* Effect.die(new Error("The built Coordinator's proof was refused"))
  }
  const proof = yield* proveClient(proofService, key, { authority, serverNonce })
  return subprotocolsWith(serverNonce, proof)
})

/** A raw request can set Host or Origin and can ask for a WebSocket upgrade. */
export const requestTo = Effect.fn("requestTo")(function* (
  { port }: BuiltServer,
  subprotocols: ReadonlyArray<string> | undefined,
  headers: Record<string, string> = {},
  path = "/rpc/client"
) {
  const offer =
    subprotocols === undefined
      ? {}
      : {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          "sec-websocket-protocol": subprotocols.join(", ")
        }
  return yield* Effect.tryPromise(
    (signal) =>
      new Promise<{ status: number | undefined; subprotocol: string | undefined; body: string }>(
        (resolve, reject) => {
          const answer = ({ statusCode, headers: received }: IncomingMessage, body = "") =>
            resolve({ status: statusCode, subprotocol: received["sec-websocket-protocol"], body })
          request({
            host: "127.0.0.1",
            port,
            path,
            signal,
            headers: { ...offer, ...headers }
          })
            .on("upgrade", (response, socket) => {
              socket.destroy()
              answer(response)
            })
            .on("response", (response) => {
              let body = ""
              response.setEncoding("utf8")
              response.on("data", (chunk: string) => {
                body += chunk
              })
              response.on("end", () => answer(response, body))
              response.on("error", reject)
            })
            .on("error", reject)
            .end()
        }
      )
  ).pipe(
    Effect.retry({
      times: 5,
      while: ({ cause }) => cause instanceof Error && "code" in cause && cause.code === "ECONNRESET"
    })
  )
})

export const enroll = Effect.fn("enroll")(function* (server: BuiltServer, input: Enrollment) {
  return yield* Effect.tryPromise(async (signal) => {
    const reply = await fetch(`http://127.0.0.1:${server.port}${enrollmentPath}`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    })
    return { status: reply.status, text: await reply.text() }
  })
})

export const enrollAdmin = Effect.fn("enrollAdmin")(function* (server: BuiltServer) {
  const fs = yield* FileSystem.FileSystem
  const code = (yield* fs.readFileString(join(server.directory, "admin-code"))).trim()
  const result = yield* enroll(server, { code, label: "Admin desktop", name: "Ada" })
  return yield* Schema.decodeEffect(Schema.fromJsonString(MachineCredential))(result.text)
}, Effect.provide(NodeFileSystem.layer))
