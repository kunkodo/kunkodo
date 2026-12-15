import { Effect } from "effect"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { ProcessTableError, systemProcesses, type ProcessTable } from "./ProcessTable.ts"

export interface AgentCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string | undefined
  readonly env: NodeJS.ProcessEnv
}

export interface AgentProcessOptions {
  /**
   * Environment variables the CLI gives only to the engineer's own extensions,
   * such as hooks. A process that has one, outside the CLI's process group, is
   * left running: a daemon that a hook starts also serves the engineer's other
   * sessions.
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

const markName = "KUNKODO_AGENT_PROCESS"

/**
 * Ends an agent CLI and everything it started: asks the CLI to exit, gives it
 * time to clean up after itself, then signals what is left. Fails if something
 * survives even that.
 *
 * Parents and the process group lead to most of it. A command that detached
 * itself (`nohup server &`) has neither link left, so the CLI has a mark in its
 * environment, which everything it starts inherits.
 */
export const endProcessTree = Effect.fn("endProcessTree")(function* (
  root: Root,
  mark: string,
  askToExit: Effect.Effect<void>,
  { keep = [], table = systemProcesses }: AgentProcessOptions = {}
) {
  // Every process found so far, with the start time that identifies it.
  const known = new Map<number, string>()
  let ownGroup = true
  const running = () => root.exitCode === null && root.signalCode === null

  const find = Effect.gen(function* () {
    const environments = yield* table.environments
    const has = (pid: number, entry: string) => environments.get(pid)?.includes(` ${entry}`)
    const rows = (yield* table.rows).filter(
      (row) =>
        row.pid !== process.pid &&
        (row.group === root.pid || !keep.some((name) => has(row.pid, `${name}=`)))
    )
    const leader = rows.find((row) => row.pid === root.pid)
    // Until Node has seen it exit, the pid cannot belong to anyone else.
    if (leader && running()) known.set(leader.pid, leader.started)
    // A group can outlive its leader, and its id is not reused before it is
    // empty. So the group is ours until another process has the pid.
    if (leader && known.get(leader.pid) !== leader.started) ownGroup = false
    const live = new Map<number, string>()
    for (const row of rows) {
      if (
        known.get(row.pid) === row.started ||
        (ownGroup && row.group === root.pid) ||
        has(row.pid, `${markName}=${mark}`)
      )
        live.set(row.pid, row.started)
    }
    for (let size = -1; size !== live.size;) {
      size = live.size
      for (const row of rows) if (live.has(row.parent)) live.set(row.pid, row.started)
    }
    for (const [pid, started] of live) known.set(pid, started)
    return live
  })

  // Look first. Once the CLI is gone, its children have lost their parent.
  yield* find.pipe(Effect.ensuring(askToExit))
  for (let waited = 0; running() && waited < 3000; waited += 50) yield* Effect.sleep(50)
  for (const [signal, grace] of [
    ["SIGTERM", 2000],
    ["SIGKILL", 1000]
  ] as const) {
    const live = yield* find
    if (!live.size) return
    // Compare the start times once more right before signalling, so that a pid
    // reused in the meantime is not hit.
    for (const row of yield* table.rows)
      if (live.get(row.pid) === row.started) yield* table.signal(row.pid, signal)
    for (let waited = 0; waited < grace; waited += 100) {
      if (!(yield* table.rows).some((row) => live.get(row.pid) === row.started)) break
      yield* Effect.sleep(100)
    }
  }
  if ((yield* find).size)
    return yield* new ProcessTableError({ message: "Some agent processes are still running." })
})

/**
 * Starts an agent CLI as the leader of its own process group. The caller owns
 * it: run `end` from a scope finalizer, and let nothing else signal it.
 *
 * `mark` is the variable that identifies what the CLI starts. Give it to a CLI
 * that can be set not to pass its own environment on.
 */
export function startAgentProcess(
  { command, args, cwd, env }: AgentCommand,
  options?: AgentProcessOptions
) {
  const mark = randomUUID()
  const child = spawn(command, args, {
    cwd,
    env: { ...env, [markName]: mark },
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
    return endProcessTree(child, mark, ask, options).pipe(
      // With no process table, only the CLI itself can be ended safely: Node
      // signals it by its handle, which a reused pid cannot have.
      Effect.tapError(() => Effect.sync(() => child.kill("SIGKILL")))
    )
  }
  return { child, end, mark: { [markName]: mark } }
}
