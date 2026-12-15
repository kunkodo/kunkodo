import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { promisify } from "node:util"

export interface ProcessRow {
  readonly pid: number
  readonly parent: number
  readonly group: number
  /** Opaque. A process that reuses a pid has a different one. */
  readonly started: string
}

export class ProcessTableError extends Schema.TaggedError<
  ProcessTableError,
  { readonly brand: unique symbol }
>()("ProcessTableError", { message: Schema.String }) {}

/** What ending an agent needs from the operating system. Tests use a fake. */
export interface ProcessTable {
  /** Every live process. Zombies are left out: they have already ended. */
  readonly rows: Effect.Effect<ReadonlyArray<ProcessRow>, ProcessTableError>
  /**
   * The environment of each process of this user, as " NAME=value" entries.
   * It holds secrets: search it, and never keep or log it. Some processes do
   * not show theirs (on macOS, the programs that ship with the system).
   */
  readonly environments: Effect.Effect<ReadonlyMap<number, string>, ProcessTableError>
  readonly signal: (pid: number, name: "SIGTERM" | "SIGKILL") => Effect.Effect<void>
}

const run = promisify(execFile)
// Start times are compared as text, so fix the language and the time zone: the
// machine's can change while an agent runs.
const ps = async (...args: string[]) =>
  (
    await run("/bin/ps", args, {
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: 2000,
      maxBuffer: 64 * 1024 * 1024
    })
  ).stdout.split("\n")

async function macRows() {
  const rows: ProcessRow[] = []
  for (const line of await ps("-axo", "pid=,ppid=,pgid=,stat=,lstart=")) {
    const [pid, parent, group, state, ...started] = line.trim().split(/\s+/)
    if (state && !state.startsWith("Z"))
      rows.push({
        pid: Number(pid),
        parent: Number(parent),
        group: Number(group),
        started: started.join(" ")
      })
  }
  return rows
}

async function macEnvironments() {
  const found = new Map<number, string>()
  for (const line of await ps("-xE", "-U", String(process.getuid?.()), "-o", "pid=,command=")) {
    const [, pid, text] = /^\s*(\d+)(.*)$/.exec(line) ?? []
    if (pid && text) found.set(Number(pid), text)
  }
  return found
}

// Linux: /proc rather than ps. A small install may have no ps, and its start
// times can differ by a second between two calls for the same process.
async function procEntries(file: string, read: (pid: number, text: string) => void) {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name))
  await Promise.all(
    pids.map(async (pid) => {
      try {
        read(Number(pid), await readFile(`/proc/${pid}/${file}`, "utf8"))
      } catch {
        // It ended in the meantime, or belongs to another user.
      }
    })
  )
}

async function linuxRows() {
  const rows: ProcessRow[] = []
  await procEntries("stat", (pid, text) => {
    // "pid (name) state ppid pgrp …": the name can hold spaces and brackets.
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
    const [state, parent, group] = fields
    const started = fields[19]
    if (state && started && !/[ZX]/.test(state))
      rows.push({ pid, parent: Number(parent), group: Number(group), started })
  })
  return rows
}

async function linuxEnvironments() {
  const found = new Map<number, string>()
  await procEntries("environ", (pid, text) => found.set(pid, " " + text.replaceAll("\0", " ")))
  return found
}

const linux = process.platform === "linux"
const reading = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: () => new ProcessTableError({ message: "Could not read the process table." })
  })

export const systemProcesses: ProcessTable = {
  rows: reading(linux ? linuxRows : macRows),
  environments: reading(linux ? linuxEnvironments : macEnvironments),
  signal: (pid, name) =>
    Effect.sync(() => {
      try {
        process.kill(pid, name)
      } catch {
        // Already gone, or no longer ours to signal. The caller looks again.
      }
    })
}
