import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk"
import { execFile, spawn, type ChildProcessByStdio } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const run = promisify(execFile)
type Child = ChildProcessByStdio<Writable, Readable, null>
interface ProcessRow {
  pid: number
  parent: number
  group: number
  started: string
}

// lstart is available in both macOS and Linux ps. Avoid command lines, which
// can contain secrets. Remember detached grandchildren before closing stdin.
async function snapshot() {
  const { stdout } = await run("/bin/ps", ["-axo", "pid=,ppid=,pgid=,lstart="], {
    timeout: 1000,
    maxBuffer: 8 * 1024 * 1024
  })
  const rows: ProcessRow[] = []
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, group, ...started] = line.trim().split(/\s+/)
    if (Number(pid) > 1 && started.length)
      rows.push({
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        started: started.join(" ")
      })
  }
  return rows
}

export function descendants(rows: ProcessRow[], root: number, known: Map<number, string>) {
  const current = new Map<number, string>()
  const rootRow = rows.find((row) => row.pid === root)
  const ownsGroup = !rootRow || !known.has(root) || known.get(root) === rootRow.started
  for (const row of rows) {
    if (
      known.get(row.pid) === row.started ||
      (ownsGroup && row.group === root && !known.has(row.pid))
    )
      current.set(row.pid, row.started)
  }
  let size
  do {
    size = current.size
    for (const row of rows) {
      if (current.has(row.parent) && !known.has(row.pid)) current.set(row.pid, row.started)
    }
  } while (current.size !== size)
  for (const [pid, start] of current) known.set(pid, start)
  return current
}

export class ClaudeProcess {
  private child?: Child
  private readonly known = new Map<number, string>()
  private initial?: Promise<void>

  readonly spawn = ({ command, args, cwd, env }: SpawnOptions): SpawnedProcess => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"]
    })
    this.child = child
    const pid = child.pid
    if (pid) {
      // Record the leader while it belongs to this ChildProcess. If it
      // exits before shutdown, its pid may already have been reused.
      this.initial = snapshot().then(
        (rows) => {
          if (child.exitCode === null && child.signalCode === null)
            descendants(rows, pid, this.known)
        },
        () => {
          /* Retry at shutdown. */
        }
      )
    }
    // The SDK closes stdin first, then has its own escalation timer. Reserve
    // forced termination for stop(), where we can verify each pid (0016).
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() {
        return child.killed
      },
      get exitCode() {
        return child.exitCode
      },
      get signalCode() {
        return child.signalCode
      },
      kill: (signal) => signal !== "SIGKILL" && child.kill(signal),
      on: child.on.bind(child),
      once: child.once.bind(child),
      off: child.off.bind(child)
    }
  }

  async stop(close: () => void) {
    const child = this.child
    const root = child?.pid
    if (!child || !root) {
      close()
      return
    }
    const known = this.known
    await this.initial
    if (!known.has(root) && (child.exitCode !== null || child.signalCode !== null)) {
      // A new process at this pid cannot be the original group leader.
      known.set(root, "exited")
    }
    try {
      descendants(await snapshot(), root, known)
    } finally {
      try {
        close()
      } finally {
        child.stdin.end()
      }
    }
    const remaining = async () => descendants(await snapshot(), root, known)
    const signal = async (name: "SIGTERM" | "SIGKILL") => {
      // Only signal previously recorded processes whose start time matches.
      const recorded = new Map(known)
      for (const [pid, start] of await remaining()) {
        if (recorded.get(pid) !== start) continue
        try {
          process.kill(pid, name)
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
        }
      }
    }
    for (const [name, grace] of [
      ["SIGTERM", 2000],
      ["SIGKILL", 500]
    ] as const) {
      const until = Date.now() + grace
      do {
        if (!(await remaining()).size) return
        await delay(75)
      } while (Date.now() < until)
      await signal(name)
    }
    await delay(100)
    if ((await remaining()).size) throw new Error("Claude process cleanup incomplete")
  }
}
