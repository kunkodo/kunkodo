import { Duration, Effect, Option, Schema } from "effect"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { isAbsolute } from "node:path"

// An app opened from the Finder (or from a desktop launcher) gets the minimal
// PATH of launchd (`/usr/bin:/bin:/usr/sbin:/sbin`), not the one that the
// engineer's shell profile builds. The Agent Manager, and the agents and git
// that it starts, inherit it, so `claude`, `codex` and Homebrew's git would not
// be found. The packaged app asks the engineer's login shell for its PATH once,
// before it starts the Agent Manager, as editors such as VS Code do.

/** The login shell did not give its PATH: it failed, or printed none. */
export class LoginShellFailed extends Schema.TaggedError<
  LoginShellFailed,
  { readonly brand: unique symbol }
>()("LoginShellFailed", { shell: Schema.String, cause: Schema.optional(Schema.Defect()) }) {
  override get message() {
    return `${this.shell} did not give its PATH.`
  }
}

// The frame around the PATH: control characters, which the shell makes from
// octal escapes. The command's own text never holds them, so a shell that
// traces its commands prints no frame, and a PATH that is taken cannot hold
// them.
const start = "\u0001KUNKODO_PATH\u0002"
const end = "\u0003KUNKODO_PATH\u0004"

/**
 * What the shell runs: fixed text, with nothing of the engineer's, the page's
 * or the environment's in it but the shell's own `$PATH`. `printf` turns the
 * escapes into the frame. Valid in sh, bash, zsh and fish (which joins a
 * quoted `$PATH` with colons).
 */
export const printPathCommand = String.raw`printf '\001KUNKODO_PATH\002%s\003KUNKODO_PATH\004' "$PATH"`

/** The folders of one framed answer, or none when it is no PATH. */
const framedPath = (path: string): Option.Option<string> => {
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return Option.none()
  const folders = path.split(":").filter((folder) => isAbsolute(folder))
  return folders.length === 0 ? Option.none() : Option.some(folders.join(":"))
}

/**
 * The PATH in the first framed answer that is one, keeping only absolute
 * folders. An answer with a control character (NUL among them, which no
 * environment can carry) or with no absolute folder is none: such as the
 * command's own text, should a profile echo it through an `echo` that turns
 * its escapes into the frame, which leaves `%s` inside.
 */
export const pathIn = (output: string): Option.Option<string> => {
  let from = output.indexOf(start)
  while (from !== -1) {
    const to = output.indexOf(end, from + start.length)
    if (to === -1) return Option.none()
    const found = framedPath(output.slice(from + start.length, to))
    if (Option.isSome(found)) return found
    from = output.indexOf(start, to + end.length)
  }
  return Option.none()
}

/**
 * The engineer's login shell: `$SHELL`, else the account's (from the system's
 * user database), and only an absolute path.
 */
export const loginShellOf = (
  environment: Readonly<Record<string, string | undefined>>,
  accountShell: string | undefined
): string | undefined =>
  [environment["SHELL"], accountShell].find(
    (shell): shell is string => shell !== undefined && shell !== "" && isAbsolute(shell)
  )

/**
 * The shell's environment: the app's, without Electron's settings for this
 * process (a profile that starts Electron would start it as Node), and with a
 * mark that a profile can test to skip slow work.
 */
export const shellEnvironment = (
  environment: Readonly<Record<string, string | undefined>>
): Record<string, string> => {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined || name.startsWith("ELECTRON_")) continue
    kept[name] = value
  }
  return { ...kept, KUNKODO_RESOLVING_ENVIRONMENT: "1" }
}

/** Where the agents' CLIs and git are commonly installed, in case the shell gave nothing. */
export const commonFolders = (home: string, platform: NodeJS.Platform): ReadonlyArray<string> => [
  ...(platform === "darwin"
    ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"]
    : ["/home/linuxbrew/.linuxbrew/bin"]),
  "/usr/local/bin",
  `${home}/.local/bin`,
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin"
]

/**
 * The PATH for the Agent Manager: the login shell's first, in its order, then
 * what the app was given, then the common folders, each absolute folder once.
 * A relative one, from any of them, would resolve against wherever a command
 * runs.
 */
export const mergePath = (
  login: string | undefined,
  given: string | undefined,
  common: ReadonlyArray<string>
): string => {
  const folders = [...(login ?? "").split(":"), ...(given ?? "").split(":"), ...common]
  return [...new Set(folders.filter((folder) => isAbsolute(folder)))].join(":")
}

/**
 * Runs the shell with these arguments, and gives what it printed on stdout.
 * Calls `framed` once stdout holds a framed PATH: from then on, the run itself
 * bounds how long the shell has to exit.
 */
export type RunShell = (
  shell: string,
  args: ReadonlyArray<string>,
  environment: Record<string, string>,
  signal: AbortSignal,
  framed: () => void
) => Promise<string>

/**
 * Asks the login shell for its PATH: interactive and login (`-i -l`), as a
 * terminal would start it, so that both kinds of profile run. A shell that
 * fails, or neither frames a PATH nor ends within `timeout`, gives none. The
 * deadline is for the frame only: once framed, the run's own grace for the
 * shell's exit applies, even past the deadline.
 */
export const loginShellPath = Effect.fn("loginShellPath")(function* (
  run: RunShell,
  shell: string,
  environment: Record<string, string>,
  timeout: Duration.Input
) {
  let framed = false
  const asked = Effect.tryPromise({
    try: (signal) =>
      run(shell, ["-i", "-l", "-c", printPathCommand], environment, signal, () => {
        framed = true
      }),
    catch: (cause) => new LoginShellFailed({ shell, cause })
  }).pipe(Effect.asSome)
  const deadline = Effect.sleep(timeout).pipe(
    Effect.andThen(Effect.suspend(() => (framed ? Effect.never : Effect.succeedNone)))
  )
  const answer = yield* Effect.raceFirst(asked, deadline)
  return Option.flatMap(answer, pathIn)
})

export interface PathSources {
  readonly run: RunShell
  /** The app's own environment. */
  readonly environment: Readonly<Record<string, string | undefined>>
  /** The account's shell, from the system's user database. */
  readonly accountShell: string | undefined
  readonly home: string
  readonly platform: NodeJS.Platform
  readonly timeout: Duration.Input
}

/**
 * The PATH for the Agent Manager, never failing: without a login shell's
 * answer, the app's own PATH and the common folders.
 */
export const agentManagerPath = Effect.fn("agentManagerPath")(function* (sources: PathSources) {
  const shell = loginShellOf(sources.environment, sources.accountShell)
  const login =
    shell === undefined
      ? Option.none<string>()
      : yield* loginShellPath(
          sources.run,
          shell,
          shellEnvironment(sources.environment),
          sources.timeout
        ).pipe(
          Effect.tap((found) =>
            Option.isNone(found)
              ? Effect.logWarning(
                  `${shell} gave no PATH within ${Duration.format(Duration.fromInputUnsafe(sources.timeout))}.`
                )
              : Effect.void
          ),
          Effect.catchTag("LoginShellFailed", (error) =>
            Effect.as(Effect.logWarning(error.message, error.cause), Option.none<string>())
          )
        )
  return mergePath(
    Option.getOrUndefined(login),
    sources.environment["PATH"],
    commonFolders(sources.home, sources.platform)
  )
})

export type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnOptions
) => ChildProcess

/** At most this much of the shell's output is kept: a PATH is far shorter. */
const outputLimit = 1024 * 1024

/**
 * The shells that are running, so that the app can end them as it quits: a
 * shell that answered has `grace` left to end by itself, and nothing else
 * would end it if the app went first.
 */
export class ShellProcesses {
  private readonly live = new Set<ChildProcess>()

  track(child: ChildProcess): void {
    this.live.add(child)
    child.once("exit", () => this.live.delete(child))
    child.once("error", () => this.live.delete(child))
  }

  /** SIGKILL to each: delivered at once, and no process survives it. */
  killAll(): void {
    for (const child of this.live) child.kill("SIGKILL")
  }

  get size(): number {
    return this.live.size
  }
}

/**
 * Runs the shell for real: no input (a profile that reads it gets nothing),
 * stdout kept, stderr dropped. Stopped with SIGKILL when the signal aborts,
 * since an interactive shell ignores SIGTERM, and tracked in `processes` until
 * it ends.
 *
 * At the first framed answer, or when the shell exits, stdout is closed and no
 * longer read: something that the profile left running can hold the pipe
 * open, and write to it, long after the shell ends. The answer counts once
 * the shell exits with 0, or if it is still running `grace` milliseconds
 * later, when it is killed. A shell that exits otherwise gives nothing. After
 * a successful exit without an answer, only what reaches stdout before it
 * closes or `grace` passes is read.
 */
export const runShellWith =
  (spawn: Spawn, processes: ShellProcesses, grace = 1000): RunShell =>
  (shell, args, environment, signal, framed) =>
    new Promise((resolve, reject) => {
      const child = spawn(shell, args, {
        env: environment,
        stdio: ["ignore", "pipe", "ignore"],
        signal,
        killSignal: "SIGKILL",
        windowsHide: true
      })
      processes.track(child)
      const exited = () => child.exitCode !== null || child.signalCode !== null
      let output = ""
      let answered = false
      let settled = false
      let waiting: ReturnType<typeof setTimeout> | undefined
      const stopReading = () => {
        child.stdout?.removeAllListeners("data")
        child.stdout?.destroy()
      }
      const finish = (result: string) => {
        if (settled) return
        settled = true
        clearTimeout(waiting)
        stopReading()
        // Only after its answer, `grace` later: a shell that has not ended.
        if (!exited()) child.kill("SIGKILL")
        resolve(result)
      }
      child.stdout?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => {
        if (output.length < outputLimit) output += chunk
        if (answered || Option.isNone(pathIn(output))) return
        answered = true
        stopReading()
        framed()
        waiting = setTimeout(() => finish(output), grace)
      })
      child.on("error", (error) => {
        stopReading()
        if (settled) return
        settled = true
        clearTimeout(waiting)
        reject(error)
      })
      child.once("exit", (code) => {
        // A failed shell's answer is no answer, and anything later is a helper's.
        if (code !== 0) return finish("")
        if (answered || child.stdout === null || child.stdout.closed) return finish(output)
        // What is left in the pipe arrives before `close`, which never comes
        // while a helper holds the pipe: then `grace` after the exit is enough.
        child.stdout.once("close", () => finish(output))
        waiting = setTimeout(() => finish(output), grace)
      })
    })
