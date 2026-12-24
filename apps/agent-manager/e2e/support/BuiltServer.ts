// Runs the built server (`dist/server/main.js`) as a process of its own, on a
// temporary folder, and connects the clients' own package to it.
import { NodeFileSystem } from "@effect/platform-node"
import { AgentManagerClient, layerWebSocketProtocol, proveAccess } from "@kunkodo/client"
import { readClientToken, writeMachineCredential } from "@kunkodo/data-directory"
import {
  AccessChallenge,
  accessKey,
  authorityOf,
  challengeUrl,
  ClientCoordinatorRpcs,
  enrollmentPath,
  type Enrollment,
  MachineCredential,
  makeNonce,
  ManagerCoordinatorRpcs,
  proveClient,
  type SessionId,
  type SessionUpdateEnvelope,
  subprotocolsWith,
  verifyServer
} from "@kunkodo/protocol"
import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { RpcClient } from "effect/rpc"
import { Socket } from "effect/socket"
import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fixtureGit } from "./Environment.ts"
import { processesIn } from "./Processes.ts"

const programs = {
  "agent-manager": {
    file: fileURLToPath(new URL("../../dist/server/main.js", import.meta.url)),
    portSetting: "KUNKODO_AGENT_MANAGER_PORT"
  },
  "workstream-coordinator": {
    file: fileURLToPath(new URL("../../dist/coordinator/main.js", import.meta.url)),
    portSetting: "KUNKODO_COORDINATOR_PORT"
  }
}

/** Waits in real time, for as long as the test has. */
export const until = Effect.fn("until")(function* (holds: () => boolean) {
  while (!holds()) yield* Effect.sleep("50 millis")
})

function kill(pid: number) {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // It has just ended.
  }
}

/**
 * Has all that works in a folder ended when the scope closes. Only for a folder
 * in which nothing of the engineer's can work. Call it after what must outlive
 * those processes, such as the folder, and before what starts them.
 */
export const endingAllIn = (folder: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (let found = processesIn(folder); found.length; found = processesIn(folder)) {
        for (const { pid } of found)
          // By now it can have ended, and its pid be another's.
          if (processesIn(folder).some((now) => now.pid === pid)) kill(pid)
        yield* Effect.sleep("50 millis")
      }
    }).pipe(Effect.timeoutOption("20 seconds"))
  )

/** A new folder, removed at the end. */
export const temporaryFolder = (parent: string) =>
  Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(parent, "kunkodo-e2e-")))),
    (folder) =>
      // A hook of the engineer's can still be writing there.
      Effect.promise(() =>
        rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      )
  )

/** A repository with one commit, on `main`. */
export function makeRepository(path: string) {
  mkdirSync(join(path, "src"), { recursive: true })
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-C", path, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: fixtureGit()
    }).trim()
  git("init", "--quiet", "--template=", "--initial-branch=main")
  // For an agent that commits: it has the engineer's git config.
  for (const [name, value] of [
    ["user.name", "Test"],
    ["user.email", "test@example.com"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", "/dev/null"]
  ] as const)
    git("config", name, value)
  git("commit", "--quiet", "--allow-empty", "--message=Start")
  return { path, git }
}

export interface Exited {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}
export interface BuiltServer {
  readonly port: number
  /** Its own data directory, in the test's folder. Never the engineer's. */
  readonly dataDir: string
  readonly signal: (name: NodeJS.Signals) => void
  /** Waits until it has exited. */
  readonly exited: Effect.Effect<Exited>
}

export class ServerExited extends Schema.TaggedError<
  ServerExited,
  { readonly brand: unique symbol }
>()("ServerExited", {
  code: Schema.NullOr(Schema.Int)
}) {
  // Not why: its log can hold something of the engineer's.
  override get message() {
    return `The server exited with ${this.code} before it was ready.`
  }
}

// Below the ports that systems hand out by themselves.
export const somePort = () => 10_000 + Math.floor(Math.random() * 20_000)

const exitOf = (child: ChildProcess) =>
  new Promise<Exited>((resolve, reject) => {
    child.on("exit", (code, signal) => resolve({ code, signal }))
    child.on("error", reject)
  })

/** The servers of one test, on one data directory and with one log. */
export function makeServers(
  folder: string,
  environment: NodeJS.ProcessEnv,
  service: keyof typeof programs = "agent-manager",
  database?: Redacted.Redacted<string>
) {
  const program = programs[service]
  const logFile = join(folder, `${service}.log`)
  const log = () => {
    try {
      return readFileSync(logFile, "utf8")
    } catch {
      return ""
    }
  }

  const dataRoot = join(folder, "data")

  const launch = Effect.fnUntraced(function* (port: number) {
    const before = log().length
    const { child, exit } = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const output = openSync(logFile, "a")
        const started = spawn(process.execPath, [program.file], {
          cwd: folder,
          env: {
            ...environment,
            // Only an explicitly provisioned test database can replace SQLite.
            KUNKODO_COORDINATOR_DATABASE_URL:
              service === "workstream-coordinator" && database !== undefined
                ? Redacted.value(database)
                : undefined,
            KUNKODO_DATA_DIR: dataRoot,
            [program.portSetting]: String(port)
          },
          stdio: ["ignore", output, output]
        })
        closeSync(output)
        return { child: started, exit: exitOf(started) }
      }),
      (started) =>
        Effect.promise(() => {
          started.child.kill("SIGKILL")
          return started.exit
        })
    )
    return {
      port,
      dataDir: join(dataRoot, service),
      signal: (name) => void child.kill(name),
      exited: Effect.promise(() => exit),
      running: () => child.exitCode === null && child.signalCode === null,
      said: () => log().slice(before)
    } satisfies BuiltServer & Record<string, unknown>
  })

  /**
   * Starts a server and waits until it serves its page, so until it has dealt
   * with what the last one left. Fails when it exits instead. On a port of its
   * own choice, unless it is given the one that a client still tries.
   */
  const startOn = Effect.fnUntraced(function* (port?: number) {
    while (true) {
      const server = yield* launch(port ?? somePort())
      // Not before the log says so: another program may have the port.
      while (server.running()) {
        if (server.said().includes("Listening on")) {
          const answer = yield* Effect.promise(() =>
            fetch(`http://127.0.0.1:${server.port}/`).then(
              async (response) => ({ status: response.status, page: await response.text() }),
              () => undefined
            )
          )
          if (answer?.status === 200) return { ...server, page: answer.page }
        }
        yield* Effect.sleep("50 millis")
      }
      const { code } = yield* server.exited
      // The server cannot pick a free port by itself.
      if (!server.said().includes("EADDRINUSE")) return yield* new ServerExited({ code })
    }
  })

  return { start: startOn(), startOn, log }
}

/** Starts an enrolled Agent Manager with a data directory of its own. */
export const startMachine = Effect.fnUntraced(function* (
  folder: string,
  environment: NodeJS.ProcessEnv,
  coordinatorPort: number,
  credential: MachineCredential
) {
  yield* writeMachineCredential(join(folder, "data", "agent-manager"), credential).pipe(
    Effect.provide(NodeFileSystem.layer),
    Effect.orDie
  )
  return yield* makeServers(folder, {
    ...environment,
    KUNKODO_COORDINATOR_URL: `http://127.0.0.1:${coordinatorPort}`,
    KUNKODO_COORDINATOR_PORT: "9"
  }).start
})

/** The client token of a server, read from its file as a client does. */
export const tokenOf = ({ dataDir }: BuiltServer) =>
  readClientToken(dataDir).pipe(Effect.provide(NodeFileSystem.layer))

export const urlOf = ({ port }: BuiltServer) => `ws://127.0.0.1:${port}/rpc`

/**
 * Connects to a server until the scope closes, with the token from its file:
 * the client asks the server to prove the token, and then proves it itself.
 */
export const connect = Effect.fn("connect")(function* (server: BuiltServer) {
  const token = yield* tokenOf(server)
  const context = yield* Layer.build(AgentManagerClient.layer({ url: urlOf(server), token }))
  return yield* AgentManagerClient.pipe(Effect.provide(context))
})
export type Client = Effect.Success<ReturnType<typeof connect>>

const coordinatorProtocol = Effect.fnUntraced(function* (
  server: BuiltServer,
  group: "client" | "manager",
  machine?: MachineCredential
) {
  const url = `ws://127.0.0.1:${server.port}/rpc/${group}`
  const secret =
    machine === undefined
      ? tokenOf(server)
      : Effect.succeed({
          machineId: machine.machineId,
          secret: Redacted.make(machine.secret)
        })
  const proof = proveAccess("workstream-coordinator", url, secret).pipe(
    Effect.mapError(
      (cause) =>
        new Socket.SocketError({
          reason: new Socket.SocketOpenError({ kind: "Unknown", cause })
        })
    )
  )
  return yield* Layer.build(
    layerWebSocketProtocol(url, proof).pipe(
      Layer.provide([
        FetchHttpClient.layer,
        Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))
      ])
    )
  )
})

export const connectCoordinator = Effect.fn("connectCoordinator")(function* (
  server: BuiltServer,
  machine?: MachineCredential
) {
  const protocol = yield* coordinatorProtocol(server, "client", machine)
  return yield* RpcClient.make(ClientCoordinatorRpcs).pipe(Effect.provide(protocol))
})

/**
 * As an Agent Manager connects, to write what an agent would have: this
 * machine's own, or an enrolled one's.
 */
export const connectAsManager = Effect.fn("connectAsManager")(function* (
  server: BuiltServer,
  machine?: MachineCredential
) {
  const protocol = yield* coordinatorProtocol(server, "manager", machine)
  return yield* RpcClient.make(ManagerCoordinatorRpcs).pipe(Effect.provide(protocol))
})

const enrol = Effect.fnUntraced(function* (server: BuiltServer, input: Enrollment) {
  const text = yield* Effect.tryPromise((signal) =>
    fetch(`http://127.0.0.1:${server.port}${enrollmentPath}`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    }).then((response) => response.text())
  )
  return yield* Schema.decodeEffect(Schema.fromJsonString(MachineCredential))(text)
})

/** Enrols the first admin of a newly started team Coordinator. */
export const enrolAdmin = Effect.fnUntraced(function* (server: BuiltServer) {
  const code = readFileSync(join(server.dataDir, "admin-code"), "utf8").trim()
  return yield* enrol(server, { code, label: "Admin desktop", name: "Ada" })
})

/** Invites a member or enrols another machine of the engineer's. */
export const enrolMachine = Effect.fn("enrolMachine")(function* (
  server: BuiltServer,
  coordinator: Effect.Success<ReturnType<typeof connectCoordinator>>,
  label: string,
  name?: string
) {
  const { code } = yield* coordinator.Invite({
    idempotencyKey: `invite ${label}`,
    ...(name === undefined ? {} : { name })
  })
  if (code === undefined) return yield* Effect.die("The invitation did not include its code")
  return yield* enrol(server, { code, label })
})

/**
 * The first half of what a client does to connect, by hand: it asks a server
 * for a challenge, and works out the proof with a token. It returns the
 * subprotocols to open a WebSocket with, and whether the server proved that
 * it has that token.
 */
export const proofFor = Effect.fn("proofFor")(
  function* (server: BuiltServer, token: Redacted.Redacted<string>) {
    const url = urlOf(server)
    const authority = authorityOf(url)
    const clientNonce = yield* makeNonce
    const text = yield* Effect.tryPromise(() =>
      fetch(challengeUrl("agent-manager", url, clientNonce)).then((response) => response.text())
    )
    const { nonce: serverNonce, proof } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(AccessChallenge)
    )(text)
    const key = yield* accessKey(token)
    return {
      serverProved: yield* verifyServer(
        "agent-manager",
        key,
        { authority, clientNonce, serverNonce },
        proof
      ),
      subprotocols: subprotocolsWith(
        serverNonce,
        yield* proveClient("agent-manager", key, { authority, serverNonce })
      )
    }
  },
  Effect.provide(Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)))
)

/** Whether the server opens a WebSocket for a client that offers these subprotocols. */
export const opensFor = (server: BuiltServer, subprotocols: ReadonlyArray<string>) =>
  Effect.promise(
    () =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket(urlOf(server), [...subprotocols])
        let opened = false
        socket.addEventListener("open", () => {
          opened = true
          socket.close(1000)
        })
        // Also when it could not be opened.
        socket.addEventListener("close", () => resolve(opened))
      })
  )

type Entry = SessionUpdateEnvelope

/** A session's updates after a cursor, up to the first one that is `last`. */
export const follow = (
  client: Client,
  sessionId: SessionId,
  afterCursor: number,
  last: (entry: Entry) => boolean
) =>
  client.SessionUpdates({ sessionId, afterCursor }).pipe(Stream.takeUntil(last), Stream.runCollect)

export const isEnd = ({ update }: Entry) =>
  update.sessionUpdate === "state_update" && update.state === "idle"
export const isRequest = ({ update }: Entry) => update.sessionUpdate === "permission_request"
export const isAnswer = ({ update }: Entry) => update.sessionUpdate === "agent_message_chunk"
/** What the agent said in some updates. */
export const textOf = (entries: ReadonlyArray<Entry>) =>
  entries
    .map(({ update }) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? update.content.text
        : ""
    )
    .join("")
