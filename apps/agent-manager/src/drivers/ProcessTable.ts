import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { promisify } from "node:util"

/** One process, with everything about it read together. */
export interface ProcessRow {
  readonly pid: number
  readonly parent: number
  /** Opaque. A process that gets this pid later has a different one, unless `recent`. */
  readonly started: string
  /**
   * The process started so short a time before it was read that another one
   * could still get its pid and the very same start time. From a later reading
   * with the same start time on, the two values name one process for good.
   */
  readonly recent: boolean
  /**
   * The entries of its environment, "NAME=value", that have one of the names
   * asked for. Empty when the process does not show its environment.
   */
  readonly environment: ReadonlyArray<string>
}

export class ProcessTableError extends Schema.TaggedError<
  ProcessTableError,
  { readonly brand: unique symbol }
>()("ProcessTableError", { message: Schema.String }) {}

/** What ending an agent needs from the operating system. Tests use a fake. */
export interface ProcessTable {
  /**
   * The live processes, this user's at least, or only the one asked for.
   * Zombies are left out: they have already ended.
   */
  readonly read: (
    names: ReadonlyArray<string>,
    pid?: number
  ) => Effect.Effect<ReadonlyArray<ProcessRow>, ProcessTableError>
  readonly signal: (pid: number, name: "SIGTERM" | "SIGKILL") => Effect.Effect<void>
}

// Only the entries asked for leave this file. The rest holds secrets.
const named = (entries: ReadonlyArray<string>, names: ReadonlyArray<string>) =>
  entries.filter((entry) => names.some((name) => entry.startsWith(name + "=")))

const run = promisify(execFile)

// pid, parent, state, start time, then the command, which can hold anything
// but a line break: ps writes those as \012.
const line = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)(.*)$/

async function ps(selection: ReadonlyArray<string>) {
  const { stdout } = await run(
    "/bin/ps",
    ["-ww", ...selection, "-o", "pid=,ppid=,stat=,lstart=,command="],
    // Start times are compared as text, so fix the language and the time zone:
    // the machine's can change while an agent runs.
    { env: { LC_ALL: "C", TZ: "UTC" }, timeout: 5000, maxBuffer: 64 * 1024 * 1024 }
  ).catch((error: unknown) => {
    // It exits 1 when the one process asked for is gone.
    if (Schema.is(Schema.Struct({ code: Schema.Literal(1), stdout: Schema.Literal("") }))(error))
      return error
    throw error
  })
  return stdout.split("\n").flatMap((text) => {
    const [, pid, parent, state, started, command] = line.exec(text) ?? []
    return pid && parent && state && started && command !== undefined
      ? [{ pid: Number(pid), parent: Number(parent), state, started, command }]
      : []
  })
}

type Listed = Awaited<ReturnType<typeof ps>>

/**
 * macOS prints the environment after the arguments, with a space between any
 * two, so only a second listing without it tells where it begins. It does not
 * say where an entry ends: a value with a space in it reads as two.
 */
export function joinListings(
  names: ReadonlyArray<string>,
  before: number,
  plain: Listed,
  full: Listed
) {
  const bare = new Map(plain.map((row) => [row.pid, row]))
  return full.flatMap(({ state, command, ...row }): ProcessRow[] => {
    if (state.startsWith("Z")) return []
    const twin = bare.get(row.pid)
    // Another process, or other arguments, so nothing says what is what.
    const shown = twin?.started === row.started && command.startsWith(twin.command + " ")
    return [
      {
        ...row,
        // Start times are in whole seconds.
        recent: !(Date.parse(row.started + " UTC") + 1000 <= before),
        environment: shown ? named(command.slice(twin.command.length).split(" "), names) : []
      }
    ]
  })
}

async function readMac(names: ReadonlyArray<string>, pid?: number) {
  const before = Date.now()
  const selection = pid === undefined ? ["-x", "-U", String(process.getuid?.())] : ["-p", `${pid}`]
  const [plain, full] = await Promise.all([ps(selection), ps(["-E", ...selection])])
  return joinListings(names, before, plain, full)
}

/** The fields of /proc/<pid>/stat from the state on. */
const statOf = async (id: string) => {
  const text = await readFile(`/proc/${id}/stat`, "utf8")
  // "pid (name) state ppid …": the name can hold spaces and brackets.
  return text.slice(text.lastIndexOf(")") + 2).split(" ")
}

/**
 * Linux: /proc rather than ps. A small install may have no ps, its start times
 * can differ by a second between two calls for the same process, and it does
 * not say where an entry of the environment ends.
 */
async function readLinux(names: ReadonlyArray<string>, pid?: number) {
  const now = Number((await readFile("/proc/uptime", "utf8")).split(" ")[0])
  const pids =
    pid === undefined ? (await readdir("/proc")).filter((name) => /^\d+$/.test(name)) : [`${pid}`]
  const read = async (id: string): Promise<ProcessRow[]> => {
    try {
      const before = await statOf(id)
      const entries = (await readFile(`/proc/${id}/environ`, "utf8").catch(() => "")).split("\0")
      const [state = "Z", parent, ...rest] = await statOf(id)
      const started = rest[17]
      // Another process has the pid by now, so the environment may be its own.
      if (!started || started !== before[19] || /[ZX]/.test(state)) return []
      return [
        {
          pid: Number(id),
          parent: Number(parent),
          started,
          // In hundredths of a second since the machine started.
          recent: !(Number(started) / 100 + 1 <= now),
          environment: named(entries, names)
        }
      ]
    } catch {
      // It ended in the meantime.
      return []
    }
  }
  return (await Promise.all(pids.map(read))).flat()
}

const read = process.platform === "linux" ? readLinux : readMac

export const systemProcesses: ProcessTable = {
  read: (names, pid) =>
    Effect.tryPromise({
      try: () => read(names, pid),
      catch: () => new ProcessTableError({ message: "Could not read the process table." })
    }),
  signal: (pid, name) =>
    Effect.sync(() => {
      try {
        process.kill(pid, name)
      } catch {
        // Already gone, or no longer ours to signal. The caller looks again.
      }
    })
}
