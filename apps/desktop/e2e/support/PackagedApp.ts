// The packaged app (`pnpm --filter @kunkodo/desktop package`), run as the
// engineer runs it: its own executable, on a data directory of the test's own.
import { Effect, Schema } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, type Page } from "playwright"
import { AppFailed, attempt, type Place, until } from "./BuiltApp.ts"

const dist = fileURLToPath(new URL("../../dist/", import.meta.url))

export interface PackagedApp {
  /** What the fuses are read from: the `.app` on macOS, the executable elsewhere. */
  readonly bundle: string
  readonly executable: string
  /** The folder with `app.asar` and `app.asar.unpacked`. */
  readonly resources: string
}

/**
 * The app that `package` left in `dist/` for this machine, or the executable
 * named by `KUNKODO_PACKAGED_APP`.
 */
export const packagedApp = (): PackagedApp => {
  const given = process.env["KUNKODO_PACKAGED_APP"]
  if (process.platform === "darwin") {
    const bundle =
      given !== undefined
        ? resolve(given, "../../..")
        : join(dist, process.arch === "arm64" ? "mac-arm64" : "mac", "Kunkodo.app")
    return {
      bundle,
      executable: join(bundle, "Contents/MacOS/Kunkodo"),
      resources: join(bundle, "Contents/Resources")
    }
  }
  const folder =
    given !== undefined
      ? resolve(given, "..")
      : join(dist, process.arch === "x64" ? "linux-unpacked" : `linux-${process.arch}-unpacked`)
  const executable = join(folder, "kunkodo")
  return { bundle: executable, executable, resources: join(folder, "resources") }
}

interface AsarEntry {
  readonly files?: { readonly [name: string]: AsarEntry }
  readonly unpacked?: boolean
}

/** The part of an asar header that says what files it has, and which are unpacked. */
const AsarEntry: Schema.Codec<AsarEntry> = Schema.Struct({
  files: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.suspend((): Schema.Codec<AsarEntry> => AsarEntry)
    )
  ),
  unpacked: Schema.optionalKey(Schema.Boolean)
})

/**
 * Every file in an asar archive, with whether it is unpacked beside it. The
 * archive starts with its header's size, then the header, which is JSON:
 * bytes 12-15 are the JSON's length, and the JSON starts at byte 16.
 */
export const asarFiles = Effect.fn("asarFiles")(function* (archive: string) {
  const json = yield* attempt(`read ${archive}`, async () => {
    const bytes = readFileSync(archive)
    return bytes.toString("utf8", 16, 16 + bytes.readUInt32LE(12))
  })
  const header = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AsarEntry))(json).pipe(
    Effect.mapError((cause) => new AppFailed({ action: `read the header of ${archive}`, cause }))
  )
  const files: Array<{ readonly path: string; readonly unpacked: boolean }> = []
  const walk = (entry: AsarEntry, path: string) => {
    if (entry.files === undefined) files.push({ path, unpacked: entry.unpacked === true })
    else for (const [name, child] of Object.entries(entry.files)) walk(child, `${path}/${name}`)
  }
  walk(header, "")
  return files
})

/**
 * Stands in for electron-vite's development server, where a development
 * build would take its page from (`ELECTRON_RENDERER_URL`), and counts what
 * asks it for anything. A packaged app never should.
 */
export const decoyDevServer = Effect.acquireRelease(
  attempt(
    "listen on 127.0.0.1:5173, where the development server would be",
    () =>
      new Promise<{ readonly url: string; readonly requests: () => number; close: () => void }>(
        (listening, fail) => {
          let requests = 0
          const server = createServer((_request, response) => {
            requests++
            response.end("<!doctype html><title>decoy</title>")
          })
          server.once("error", fail)
          server.listen(5173, "127.0.0.1", () =>
            listening({
              url: "http://127.0.0.1:5173/",
              requests: () => requests,
              close: () => server.close()
            })
          )
        }
      )
  ),
  (decoy) => Effect.sync(decoy.close)
)

/** Waits until `find` finds something, for at most 30 seconds. */
const waitFor = <A>(action: string, find: () => A | undefined) =>
  until(Effect.sync(() => find() !== undefined)).pipe(
    Effect.timeoutOption("30 seconds"),
    Effect.flatMap(() => {
      const found = find()
      return found === undefined ? Effect.fail(new AppFailed({ action })) : Effect.succeed(found)
    })
  )

export interface RunningPackagedApp extends StartedPackagedApp {
  readonly browser: Browser
  readonly page: Page
}

/** Whether the process is still there. */
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null

/**
 * A stand-in for the engineer's login shell, in the test's folder: it prints
 * what `profile` says, with `prefix` put in front of PATH, then runs the
 * command that the app gave it (`-i -l -c <command>`). The packaged app asks
 * `$SHELL`, else the account's own shell: every packaged test gives it this.
 */
export const standInShell = (
  place: Place,
  { prefix, after = "" }: { readonly prefix?: string; readonly after?: string } = {}
) => {
  const shell = join(place.folder, "login-shell")
  writeFileSync(
    shell,
    [
      "#!/bin/sh",
      'echo "profile noise"',
      ...(prefix === undefined ? [] : [`PATH="${prefix}:$PATH"`, "export PATH"]),
      '/bin/sh -c "$4"',
      after
    ].join("\n") + "\n"
  )
  chmodSync(shell, 0o755)
  return shell
}

export interface StartedPackagedApp {
  readonly child: ChildProcess
  /** What the app printed on stderr so far. */
  readonly stderr: () => string
  /** Whether it is still running. */
  readonly running: () => boolean
  /**
   * Why it stopped: what it printed, and the error of a spawn that failed,
   * which Node reports as an event rather than a throw.
   */
  readonly stopped: () => AppFailed
}

/**
 * Starts the packaged executable with these arguments until the scope closes,
 * then quits it (SIGTERM, as a session's end does; SIGKILL after 10 s).
 * Chromium's sandbox stays on, as for the engineer, except as root
 * (`KUNKODO_E2E_NO_SANDBOX=1`).
 */
export const startPackagedApp = Effect.fn("startPackagedApp")(function* (
  app: PackagedApp,
  place: Place,
  environment: Record<string, string>,
  args: ReadonlyArray<string>
) {
  // Without it, the app would run the engineer's own login shell.
  if (environment["SHELL"] === undefined)
    return yield* new AppFailed({ action: "start the packaged app without a stand-in SHELL" })
  const sandboxed = process.env["KUNKODO_E2E_NO_SANDBOX"] !== "1"
  let output = ""
  let failure: Error | undefined
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const started = spawn(app.executable, [...args, ...(sandboxed ? [] : ["--no-sandbox"])], {
        env: environment,
        cwd: place.folder,
        stdio: ["ignore", "ignore", "pipe"]
      })
      started.on("error", (error) => (failure = error))
      started.stderr?.setEncoding("utf8")
      started.stderr?.on("data", (chunk: string) => (output += chunk))
      return started
    }),
    (started) =>
      Effect.gen(function* () {
        if (!running(started)) return
        started.kill("SIGTERM")
        const ended = yield* until(Effect.sync(() => !running(started))).pipe(
          Effect.timeoutOption("10 seconds")
        )
        if (ended._tag === "None") started.kill("SIGKILL")
      })
  )
  return {
    child,
    stderr: () => output,
    running: () => failure === undefined && running(child),
    stopped: () =>
      new AppFailed({
        action: `keep ${app.executable} running. Its output:\n${output}`,
        cause: failure
      })
  } satisfies StartedPackagedApp
})

/**
 * Starts the packaged executable, and connects to its page over Chromium's
 * DevTools protocol (`--remote-debugging-port`, with the test-only opt-in
 * that the packaged app needs to keep it): Playwright's Electron launcher
 * needs the main process's `--inspect`, which the package's fuses turn off.
 */
export const openPackagedApp = Effect.fn("openPackagedApp")(function* (
  app: PackagedApp,
  place: Place,
  environment: Record<string, string>
) {
  const started = yield* startPackagedApp(
    app,
    place,
    { ...environment, KUNKODO_ALLOW_REMOTE_DEBUGGING: "1" },
    ["--remote-debugging-port=0"]
  )
  const devTools = /DevTools listening on (ws:\/\/\S+)/
  const endpoint = yield* waitFor("see the packaged app's DevTools address", () =>
    started.running() ? devTools.exec(started.stderr())?.[1] : "stopped"
  )
  if (endpoint === "stopped") return yield* started.stopped()
  const browser = yield* Effect.acquireRelease(
    attempt("connect over the DevTools protocol", () => chromium.connectOverCDP(endpoint)),
    // Disconnects only: the app goes on until it is stopped.
    (connected) => Effect.promise(() => connected.close().catch(() => undefined))
  )
  const page = yield* waitFor("find the app's page at kunkodo://app", () =>
    browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith("kunkodo://app/"))
  )
  return { ...started, browser, page } satisfies RunningPackagedApp
})

/** The command lines of every process that this user can see. */
export const processes = attempt(
  "list the processes",
  () =>
    new Promise<ReadonlyArray<string>>((done, fail) => {
      const ps = spawn("ps", ["-A", "-o", "args="], { stdio: ["ignore", "pipe", "ignore"] })
      let listing = ""
      ps.stdout.setEncoding("utf8")
      ps.stdout.on("data", (chunk: string) => (listing += chunk))
      ps.on("error", fail)
      ps.on("close", () => done(listing.split("\n")))
    })
)
