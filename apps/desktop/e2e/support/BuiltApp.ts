// Runs the built app (`out/`) with Playwright's Electron support, on a data
// directory of the test's own, never the engineer's.
import { NodeFileSystem } from "@effect/platform-node"
import { AgentManagerClient, CoordinatorClient, coordinatorRpcUrl, rpcUrl } from "@kunkodo/client"
import { readClientToken } from "@kunkodo/data-directory"
import { Context, Effect, Layer, Schema } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { _electron, type ElectronApplication, type Page } from "playwright"
import { offline } from "../../../agent-manager/e2e/support/Environment.ts"
import { processesIn } from "../../../agent-manager/e2e/support/Processes.ts"

const main = fileURLToPath(new URL("../../out/main/index.js", import.meta.url))
/** The `electron` package gives its binary's path to Node. */
const electronBinary = createRequire(import.meta.url)("electron") as string

/** A call of Playwright's, or of the app, that failed. */
export class AppFailed extends Schema.TaggedError<AppFailed, { readonly brand: unique symbol }>()(
  "AppFailed",
  { action: Schema.String, cause: Schema.optional(Schema.Defect()) }
) {
  override get message() {
    return `Could not ${this.action}.`
  }
}

/** The test's Agent Manager did not exit when asked to stop, and was killed. */
export class ServiceStillRunning extends Schema.TaggedError<
  ServiceStillRunning,
  { readonly brand: unique symbol }
>()("ServiceStillRunning", { dataRoot: Schema.String, service: Schema.String }) {
  override get message() {
    return `The test's ${this.service} in ${this.dataRoot} did not exit when asked to stop, and was killed.`
  }
}

/** A promise of Playwright's, as an effect that fails with what it was for. */
export const attempt = <A>(action: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new AppFailed({ action, cause }) })

/** Waits in real time, for as long as the test has. */
export const until = Effect.fn("until")(function* <E>(holds: Effect.Effect<boolean, E>) {
  while (!(yield* holds)) yield* Effect.sleep("100 millis")
})

/** A folder of the test's own, with a home and a data root in it, removed at the end. */
export const temporaryPlace = Effect.acquireRelease(
  Effect.sync(() => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "kunkodo-desktop-e2e-")))
    mkdirSync(join(folder, "home"))
    return {
      folder,
      home: join(folder, "home"),
      dataRoot: join(folder, "data"),
      // Below the ports that systems hand out by themselves.
      port: 20_000 + Math.floor(Math.random() * 10_000),
      coordinatorPort: 30_000 + Math.floor(Math.random() * 10_000)
    }
  }),
  ({ folder }) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
)
export type Place = Effect.Success<typeof temporaryPlace>

/**
 * The app's environment: nothing of the engineer's but what Electron needs to
 * run, and no agent CLI.
 */
export const environmentOf = (place: Place): Record<string, string> => {
  const kept: Record<string, string> = {}
  for (const name of ["PATH", "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]) {
    const value = process.env[name]
    if (value !== undefined) kept[name] = value
  }
  return {
    ...kept,
    ...offline,
    HOME: place.home,
    KUNKODO_DATA_DIR: place.dataRoot,
    KUNKODO_AGENT_MANAGER_PORT: String(place.port),
    KUNKODO_COORDINATOR_PORT: String(place.coordinatorPort),
    // The page asks about both agents. Point the Agent Manager at CLIs that are
    // not there, so that it runs none of the engineer's (Codex's would write
    // its state into the test's home, and fetch plugins) and every machine
    // sees the same: neither installed.
    KUNKODO_CLAUDE_PATH: join(place.folder, "no-claude"),
    KUNKODO_CODEX_PATH: join(place.folder, "no-codex")
  }
}

/** The connection's line at the foot of the sidebar: its phrase, and its muted detail. */
export type Row = "connection" | "connection-detail"

export interface RunningApp {
  readonly app: ElectronApplication
  readonly page: Page
  /** Whether Chromium's sandbox is on, as it is everywhere but as root. */
  readonly sandboxed: boolean
  /** What the page shows in one of the connection's rows. */
  readonly shows: (row: Row) => Effect.Effect<string, AppFailed>
}

/**
 * Opens the app, until the scope closes. Chromium's sandbox stays on, as for
 * the engineer: Playwright turns it off on Linux unless told not to. Only as
 * root, as in a container, does Chromium refuse to start with it; there
 * `KUNKODO_E2E_NO_SANDBOX=1` turns it off (the page stays sandboxed from Node
 * all the same).
 */
export const openApp = Effect.fn("openApp")(function* (
  place: Place,
  agentEnvironment?: Record<string, string>
) {
  const sandboxed = process.env["KUNKODO_E2E_NO_SANDBOX"] !== "1"
  // Closed with the scope however what follows goes.
  const app = yield* Effect.acquireRelease(
    attempt("launch the app", () =>
      _electron.launch({
        executablePath: electronBinary,
        args: [...(sandboxed ? [] : ["--no-sandbox"]), main],
        chromiumSandbox: sandboxed,
        env: { ...environmentOf(place), ...agentEnvironment },
        cwd: place.folder
      })
    ),
    (opened) =>
      // A second close, after the test's own, has nothing to do.
      Effect.promise(() => opened.close().catch(() => undefined))
  )
  const page = yield* attempt("open the window", () => app.firstWindow())
  const shows = (row: Row) =>
    attempt(`read the ${row} row`, () => page.getByTestId(row).innerText({ timeout: 30_000 }))
  return { app, page, sandboxed, shows } satisfies RunningApp
})

/** The Agent Manager's log, in the test's data directory. */
export const logOf = (place: Place) => {
  try {
    return readFileSync(join(place.dataRoot, "agent-manager", "agent-manager.log"), "utf8")
  } catch {
    return ""
  }
}

/** Whether anything answers HTTP at the Agent Manager's port. */
export const answers = (place: Place) =>
  Effect.promise(() =>
    fetch(`http://127.0.0.1:${place.port}/`, { signal: AbortSignal.timeout(2000) }).then(
      () => true,
      () => false
    )
  )

/** A client of the Agent Manager, as the page has: the token from its file, and the proof. */
export const connect = Effect.fn("connect")(function* (place: Place) {
  const token = yield* readClientToken(join(place.dataRoot, "agent-manager")).pipe(
    Effect.provide(NodeFileSystem.layer)
  )
  const built = yield* Layer.build(
    AgentManagerClient.layer({ url: rpcUrl(`http://127.0.0.1:${place.port}`), token })
  )
  return Context.get(built, AgentManagerClient)
})

export const connectCoordinator = Effect.fn("connectCoordinator")(function* (place: Place) {
  const token = yield* readClientToken(join(place.dataRoot, "workstream-coordinator")).pipe(
    Effect.provide(NodeFileSystem.layer)
  )
  const built = yield* Layer.build(
    CoordinatorClient.layer({
      url: coordinatorRpcUrl(`http://127.0.0.1:${place.coordinatorPort}`),
      token
    })
  )
  return Context.get(built, CoordinatorClient)
})

/**
 * Once the Coordinator that the app started proves its token and answers
 * `Health`. An app that quits before then leaves it starting, and an app opened
 * next starts one of its own: the first can then come up after the test has
 * stopped the second.
 */
export const coordinatorLive = Effect.fn("coordinatorLive")(function* (place: Place) {
  // It writes the token once it holds its database, before it serves.
  yield* until(
    Effect.sync(() => existsSync(join(place.dataRoot, "workstream-coordinator", "client-token")))
  )
  // Calls wait for the first connection, while it comes up.
  const coordinator = yield* connectCoordinator(place)
  return yield* coordinator.Health()
})

/** A Coordinator row persisted by the renderer through its collection wrapper. */
export const cachedRow = (place: Place, collection: string, key: string) =>
  Effect.sync(() => {
    const filename = join(place.dataRoot, "desktop", "collections.sqlite")
    if (!existsSync(filename)) return undefined
    const db = new DatabaseSync(filename, { readOnly: true })
    try {
      const table = db
        .prepare("SELECT table_name FROM collection_registry WHERE collection_id = ?")
        .get(collection)?.["table_name"]
      if (typeof table !== "string" || !/^[a-z0-9_]+$/i.test(table)) return undefined
      const value = db.prepare(`SELECT value FROM "${table}" WHERE key = ?`).get(`s:${key}`)?.[
        "value"
      ]
      return typeof value === "string" ? (JSON.parse(value) as unknown) : undefined
    } finally {
      db.close()
    }
  })

type Service = "agent-manager" | "workstream-coordinator"

/** The test's services, whose working directory is under its own data root. */
const processesOf = (place: Place, service: Service) =>
  Effect.try({
    try: () =>
      processesIn(join(place.dataRoot, service)).filter(({ command }) =>
        command.endsWith(`/${service}/main.js`)
      ),
    catch: (cause) => new AppFailed({ action: `list the test's ${service} processes`, cause })
  })

export const agentManagersAt = (place: Place) => processesOf(place, "agent-manager")
export const coordinatorsAt = (place: Place) => processesOf(place, "workstream-coordinator")

/** Ends a process at once, unless it has ended already. */
const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // It has just ended.
  }
}

/**
 * Stops the Agent Manager that the app left running, as it does on purpose,
 * also one that is still starting, and fails when it does not stop when asked.
 * Then it is killed, so that no test leaves one behind. Run it once the app has
 * quit: an open app starts it again.
 */
const stopService = Effect.fn("stopService")(function* (place: Place, service: Service) {
  const processes = processesOf(place, service)
  const gone = Effect.map(processes, (found) => found.length === 0)
  if (yield* gone) return
  const tokenFile = join(place.dataRoot, service, "client-token")
  const stopped = yield* Effect.gen(function* () {
    yield* Effect.gen(function* () {
      // It writes the token once it holds its database, before it listens.
      yield* until(Effect.sync(() => existsSync(tokenFile)))
      // Calls wait for the first connection, while it comes up.
      const client = yield* service === "agent-manager" ? connect(place) : connectCoordinator(place)
      yield* client.Shutdown()
    }).pipe(
      // Its answer can be lost as it stops: whether it exits is what counts.
      Effect.ignore,
      Effect.forkScoped
    )
    yield* until(gone)
  }).pipe(Effect.scoped, Effect.timeoutOption("25 seconds"))
  if (stopped._tag === "Some") return
  // Only processes in the test's own folder, listed just now.
  for (const { pid } of yield* processes) kill(pid)
  yield* until(gone).pipe(Effect.timeoutOption("5 seconds"))
  return yield* new ServiceStillRunning({ dataRoot: place.dataRoot, service })
})

export const stopServices = (place: Place) =>
  Effect.all([stopService(place, "agent-manager"), stopService(place, "workstream-coordinator")], {
    concurrency: "unbounded"
  }).pipe(Effect.asVoid)
