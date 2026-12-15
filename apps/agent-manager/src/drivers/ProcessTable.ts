import { Effect, Schema, Semaphore } from "effect"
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
   * The live processes, this user's at least. Zombies are left out: they have
   * already ended. What each row says of its parent holds for the parent's row
   * too. Fails when a process that is still there cannot be read, since it
   * could be an agent's, or a hook.
   */
  readonly read: (
    names: ReadonlyArray<string>
  ) => Effect.Effect<ReadonlyArray<ProcessRow>, ProcessTableError>
  readonly signal: (pid: number, name: "SIGTERM" | "SIGKILL") => Effect.Effect<void>
}

const unreadable = () => new ProcessTableError({ message: "could not read the process table" })

// Only the entries asked for leave this file. The rest holds secrets.
const named = (entries: ReadonlyArray<string>, names: ReadonlyArray<string>) =>
  entries.filter((entry) => names.some((name) => entry.startsWith(name + "=")))

const run = promisify(execFile)

// pid, parent, state, start time, then the command, which can hold anything
// but a line break: ps writes those as \012.
const line = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)(.*)$/

async function ps(...options: ReadonlyArray<string>) {
  const { stdout } = await run(
    "/bin/ps",
    ["-ww", "-x", "-U", String(process.getuid?.()), ...options].concat(
      "-o",
      "pid=,ppid=,stat=,lstart=,command="
    ),
    // Start times are compared as text, so fix the language and the time zone:
    // the machine's can change while an agent runs.
    { env: { LC_ALL: "C", TZ: "UTC" }, timeout: 5000, maxBuffer: 64 * 1024 * 1024 }
  )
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
 * two, so only a listing without it tells where it begins. It does not say
 * where an entry ends: a value with a space in it reads as two.
 *
 * `first` and `last` are listings without it, from before and after `full`: a
 * process can start, or become another program, between two of them. Undefined
 * when one did so too fast to tell, or is just ending: read them all again.
 */
export function joinListings(
  names: ReadonlyArray<string>,
  before: number,
  first: Listed,
  full: Listed,
  last: Listed
): ReadonlyArray<ProcessRow> | undefined {
  const [earlier, later] = [first, last].map(
    (rows) => new Map(rows.flatMap((row) => (row.state.startsWith("Z") ? [] : [[row.pid, row]])))
  )
  const joined: ProcessRow[] = []
  for (const { state: _, command, ...row } of full) {
    const now = later?.get(row.pid)
    // It has ended.
    if (now?.started !== row.started) continue
    const bare = [earlier?.get(row.pid), now]
      .filter((twin) => twin?.started === row.started)
      .map((twin) => twin?.command ?? "")
      .filter((shown) => (command + " ").startsWith(shown + " "))
      .toSorted((a, b) => b.length - a.length)[0]
    if (bare === undefined) return undefined
    joined.push({
      ...row,
      // Start times are in whole seconds.
      recent: !(Date.parse(row.started + " UTC") + 1000 <= before),
      environment: named(command.slice(bare.length).split(" "), names)
    })
  }
  return joined
}

const readMac = (names: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async () => {
      const before = Date.now()
      const first = await ps()
      // One listing has the parents and the environment of all.
      const full = await ps("-E")
      return joinListings(names, before, first, full, await ps())
    },
    catch: unreadable
  }).pipe(Effect.filterOrFail((rows) => rows !== undefined, unreadable))

/** Where Linux shows its processes. Tests use a fake. */
export interface Proc {
  readonly list: () => Promise<ReadonlyArray<string>>
  readonly read: (path: string) => Promise<string>
}

const coded = Schema.is(Schema.Struct({ code: Schema.String }))
// Hidden: another user's process, or one that shows its environment to nobody.
const reasonOf = (error: unknown) =>
  !coded(error)
    ? "failed"
    : ["ENOENT", "ESRCH"].includes(error.code)
      ? "gone"
      : ["EACCES", "EPERM"].includes(error.code)
        ? "hidden"
        : "failed"

/** Looks at each of the processes that is still there. */
const look = <A>(
  pids: Iterable<string>,
  self: (pid: string) => Effect.Effect<A, ReturnType<typeof reasonOf>>
) =>
  Effect.forEach(
    pids,
    (pid) =>
      self(pid).pipe(
        Effect.map((value) => [[pid, value] as const]),
        Effect.catchIf(
          (reason) => reason !== "failed",
          () => Effect.succeed([])
        )
      ),
    { concurrency: "unbounded" }
  ).pipe(Effect.map((found) => new Map(found.flat())))

/**
 * Linux: /proc rather than ps. A small install may have no ps, its start times
 * can differ by a second between two calls for the same process, and it does
 * not say where an entry of the environment ends.
 *
 * At most `limit` files are open at once, however many readings there are.
 */
export const readLinux = (proc: Proc, limit = 32) => {
  const permits = Semaphore.makeUnsafe(limit)
  const text = (path: string) =>
    Effect.tryPromise({ try: () => proc.read(`/proc/${path}`), catch: reasonOf }).pipe(
      permits.withPermit
    )
  /** The fields of its stat file from the state on. */
  const statOf = (pid: string) =>
    text(`${pid}/stat`).pipe(
      Effect.map((stat) => {
        // "pid (name) state ppid …": the name can hold spaces and brackets.
        const [state = "Z", parent, ...rest] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
        return { state, parent: Number(parent), started: rest[17] ?? "" }
      })
    )
  const environmentOf = (pid: string) =>
    text(`${pid}/environ`).pipe(
      Effect.map((entries) => entries.split("\0")),
      Effect.catchIf(
        (reason) => reason === "hidden",
        () => Effect.succeed([])
      )
    )
  return Effect.fn("readLinux")(function* (names: ReadonlyArray<string>) {
    const uptime = Number((yield* text("uptime")).split(" ")[0])
    const listed = yield* Effect.tryPromise({ try: () => proc.list(), catch: reasonOf })
    // The files are read one by one, so look three times. A process that is the
    // same at the first and the last was it in between as well, when its
    // environment was read, and when others named it as their parent.
    const first = yield* look(
      listed.filter((name) => /^\d+$/.test(name)),
      statOf
    )
    const middle = yield* look(first.keys(), (pid) => Effect.all([environmentOf(pid), statOf(pid)]))
    const last = yield* look(middle.keys(), statOf)
    const rows: ProcessRow[] = []
    for (const [pid, [environment, { parent, started }]] of middle) {
      const now = last.get(pid)
      if (first.get(pid)?.started !== started || now?.started !== started) continue
      if (/[ZX]/.test(now.state)) continue
      rows.push({
        pid: Number(pid),
        parent,
        started,
        // In hundredths of a second since the machine started.
        recent: !(Number(started) / 100 + 1 <= uptime),
        environment: named(environment, names)
      })
    }
    return rows
  }, Effect.mapError(unreadable))
}

export const systemProcesses: ProcessTable = {
  read:
    process.platform === "linux"
      ? readLinux({ list: () => readdir("/proc"), read: (path) => readFile(path, "utf8") })
      : readMac,
  signal: (pid, name) =>
    Effect.sync(() => {
      try {
        process.kill(pid, name)
      } catch {
        // Already gone, or no longer ours to signal. The caller looks again.
      }
    })
}
