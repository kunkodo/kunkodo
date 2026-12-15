// Runs the built server (`dist/server/main.js`) as a process of its own, on a
// temporary folder, and connects the clients' own package to it.
import { AgentManagerClient } from "@kunkodo/client"
import type { SessionId, SessionUpdateEnvelope } from "@kunkodo/protocol"
import { Effect, Layer, Schema, Stream } from "effect"
import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fixtureGit } from "./Environment.ts"
import { type FoundProcess, processesIn } from "./Processes.ts"

const program = fileURLToPath(new URL("../../dist/server/main.js", import.meta.url))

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
 * Ends what works in a folder and is `ours`. Looks at a process again right
 * before its signal: by then it can have ended, and its pid be another's.
 */
export const endAllIn = Effect.fnUntraced(function* (
  folder: string,
  ours: (found: FoundProcess) => boolean
) {
  const left = () => processesIn(folder).filter(ours)
  for (let found = left(); found.length; found = left()) {
    for (const { pid } of found) if (left().some((now) => now.pid === pid)) kill(pid)
    yield* Effect.sleep("50 millis")
  }
})

/**
 * Has what is left in a folder ended when the scope closes. Call it after what
 * must outlive those processes, such as the folder, and before what starts them.
 */
export const endingAllIn = (folder: string, ours: (found: FoundProcess) => boolean) =>
  Effect.addFinalizer(() =>
    endAllIn(folder, ours).pipe(
      Effect.timeoutOption("20 seconds"),
      Effect.andThen(
        Effect.suspend(() => {
          const { length } = processesIn(folder)
          return length ? Effect.logWarning(`Left ${length} processes alone.`) : Effect.void
        })
      )
    )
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
const somePort = () => 10_000 + Math.floor(Math.random() * 20_000)

const exitOf = (child: ChildProcess) =>
  new Promise<Exited>((resolve, reject) => {
    child.on("exit", (code, signal) => resolve({ code, signal }))
    child.on("error", reject)
  })

/** The servers of one test, on one data directory and with one log. */
export function makeServers(folder: string, environment: NodeJS.ProcessEnv) {
  const logFile = join(folder, "server.log")
  const log = () => {
    try {
      return readFileSync(logFile, "utf8")
    } catch {
      return ""
    }
  }

  const launch = Effect.fnUntraced(function* (port: number) {
    const before = log().length
    const { child, exit } = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const output = openSync(logFile, "a")
        const started = spawn(process.execPath, [program], {
          cwd: folder,
          env: {
            ...environment,
            KUNKODO_DATA_DIR: join(folder, "data"),
            KUNKODO_AGENT_MANAGER_PORT: String(port)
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
      signal: (name) => void child.kill(name),
      exited: Effect.promise(() => exit),
      running: () => child.exitCode === null && child.signalCode === null,
      said: () => log().slice(before)
    } satisfies BuiltServer & Record<string, unknown>
  })

  /**
   * Starts a server and waits until it serves its page, so until it has dealt
   * with what the last one left. Fails when it exits instead.
   */
  const start = Effect.gen(function* () {
    while (true) {
      const server = yield* launch(somePort())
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

  return { start, log }
}

/** Connects to a server until the scope closes. */
export const connect = Effect.fn("connect")(function* ({ port }: BuiltServer) {
  const context = yield* Layer.build(AgentManagerClient.layer(`ws://127.0.0.1:${port}/rpc`))
  return yield* AgentManagerClient.pipe(Effect.provide(context))
})
export type Client = Effect.Success<ReturnType<typeof connect>>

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
