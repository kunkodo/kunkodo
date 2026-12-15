import type { SessionId } from "@kunkodo/protocol"
import { Effect, Schedule } from "effect"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  type ProcessRow,
  type ProcessTable,
  ProcessTableError,
  systemProcesses
} from "./ProcessTable.ts"

export interface AgentCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string | undefined
  readonly env: NodeJS.ProcessEnv
}

export interface AgentProcessOptions {
  /**
   * Environment variables the CLI gives only to the engineer's own extensions,
   * such as hooks. A process that has one is never signalled: a daemon that a
   * hook starts also serves the engineer's other sessions.
   */
  readonly keep?: ReadonlyArray<string>
  readonly table?: ProcessTable
}

/** The part of Node's ChildProcess that says whether the CLI still runs. */
interface Root {
  readonly pid?: number | undefined
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
}

// Both are in the environment of an agent CLI, which everything it starts
// inherits. The first is the same for every process of a session, so the next
// Agent Manager can find what one that was killed left behind. The second is
// this process's alone, so that ending it late cannot hit the next one.
const sessionMark = "KUNKODO_SESSION"
const processMark = "KUNKODO_AGENT_PROCESS"

const pids = (rows: ReadonlyArray<ProcessRow>) => rows.map((row) => row.pid).join(", ")

/**
 * Ends every process that is proven to be the agent's: asks the CLI to exit,
 * gives it time to clean up after itself, then signals what is left. Fails if
 * something survives even that, or if the processes cannot be read, so that
 * nobody knows.
 *
 * What counts as proof, in one reading of all processes right before each
 * signal:
 *
 * - It has the mark in its environment. That also finds a command that detached
 *   itself (`nohup server &`).
 * - Its parent is one of these processes, in that same reading.
 * - It was one of them in an earlier reading, at a time from which on its pid
 *   and start time cannot name another process. Its parent may be gone since.
 *
 * A process group is no proof, since another program can get its id. Whatever
 * is not proven is left running, and logged if it once was.
 */
export const endProcesses = Effect.fn("endProcesses")(
  function* (
    mark: string,
    { keep = [], table = systemProcesses }: AgentProcessOptions = {},
    root?: Root,
    askToExit: Effect.Effect<void> = Effect.void
  ) {
    const names = [mark.slice(0, mark.indexOf("=")), ...keep]
    // By pid, the start time. `proven` has those that cannot be confused.
    const seen = new Map<number, string>()
    const proven = new Map<number, string>()

    const running = () =>
      root?.pid !== undefined && root.exitCode === null && root.signalCode === null
    // Until Node has seen it exit, the pid cannot belong to anyone else.
    const isRoot = (row: ProcessRow) => row.pid === root?.pid && running()
    const kept = (row: ProcessRow) =>
      !isRoot(row) && row.environment.some((entry) => keep.some((k) => entry.startsWith(k + "=")))
    const isOurs = (row: ProcessRow, live: ReadonlyMap<number, ProcessRow>) =>
      row.pid !== process.pid &&
      !kept(row) &&
      (isRoot(row) ||
        row.environment.includes(mark) ||
        proven.get(row.pid) === row.started ||
        live.has(row.parent))

    let rows: ReadonlyArray<ProcessRow> = []
    const find = Effect.gen(function* () {
      rows = yield* table
        .read(names)
        .pipe(Effect.retry({ times: 3, schedule: Schedule.spaced("200 millis") }))
      const live = new Map<number, ProcessRow>()
      for (let size = -1; size !== live.size;) {
        size = live.size
        for (const row of rows) if (isOurs(row, live)) live.set(row.pid, row)
      }
      for (const { pid, started, recent } of live.values()) {
        seen.set(pid, started)
        if (!recent) proven.set(pid, started)
      }
      return live
    })

    // Look first. Once the CLI is gone, its children have lost their parent.
    if (root) yield* find.pipe(Effect.ensuring(askToExit))
    for (let waited = 0; running() && waited < 3000; waited += 50) yield* Effect.sleep(50)
    let live = yield* find
    for (const [signal, grace] of [
      ["SIGTERM", 2000],
      ["SIGKILL", 1000]
    ] as const) {
      if (!live.size) break
      // Children before their parents, which are the proof for some of them.
      for (const pid of [...live.keys()].toReversed())
        if ((yield* find).has(pid)) yield* table.signal(pid, signal)
      for (let waited = 0; live.size && waited < grace; waited += 200) {
        yield* Effect.sleep(200)
        live = yield* find
      }
    }

    const hooks = rows.filter((row) => row.environment.includes(mark) && kept(row))
    if (hooks.length) yield* Effect.logInfo(`Left the engineer's hooks running: ${pids(hooks)}`)
    const unproven = rows.filter(
      (row) => seen.get(row.pid) === row.started && !live.has(row.pid) && !kept(row)
    )
    if (unproven.length)
      yield* Effect.logWarning(
        `Left processes running that may be an agent's, without proof: ${pids(unproven)}`
      )
    if (live.size)
      return yield* new ProcessTableError({ message: `still running: ${pids([...live.values()])}` })
  },
  Effect.tapError(({ message }) =>
    Effect.logError(`Could not confirm that an agent's processes have ended: ${message}`)
  )
)

/** Ends what earlier processes of a session left running, before the next one starts. */
export const endLeftovers = (sessionId: SessionId, options?: AgentProcessOptions) =>
  endProcesses(`${sessionMark}=${sessionId}`, options)

/**
 * Starts an agent CLI. The caller owns it: run `end` from a scope finalizer,
 * and let nothing else signal it.
 *
 * `marks` are the variables that identify what the CLI starts. Give them to a
 * CLI that can be set not to pass its own environment on.
 */
export function startAgentProcess(
  { command, args, cwd, env }: AgentCommand,
  sessionId?: SessionId,
  options?: AgentProcessOptions
) {
  const mark = randomUUID()
  const marks = { ...(sessionId ? { [sessionMark]: sessionId } : {}), [processMark]: mark }
  const child = spawn(command, args, {
    cwd,
    env: { ...env, ...marks },
    // In a process group of its own, so that Ctrl-C in the Agent Manager's
    // terminal does not reach it.
    detached: true,
    // stderr can quote prompts and file contents, so it is not captured.
    stdio: ["pipe", "pipe", "ignore"]
  })
  // Without a listener, a failed spawn or a write to a CLI that has just
  // exited would crash the Agent Manager. Both also show up as its exit.
  child.on("error", () => {})
  child.stdin.on("error", () => {})

  const end = (askToExit: Effect.Effect<void> = Effect.void) => {
    const ask = Effect.andThen(
      askToExit,
      Effect.sync(() => {
        child.stdin.end()
      })
    )
    if (child.pid === undefined) return ask
    return endProcesses(`${processMark}=${mark}`, options, child, ask).pipe(
      // With no process table, only the CLI itself can be ended safely: Node
      // signals it by its handle, which a reused pid cannot have.
      Effect.tapError(() => Effect.sync(() => child.kill("SIGKILL")))
    )
  }
  return { child, end, marks }
}
