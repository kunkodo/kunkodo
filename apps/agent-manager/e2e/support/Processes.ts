// Finds the processes of an agent without the marks that the Agent Manager
// itself goes by: a test that used those would only check them against
// themselves. The fake Codex runs this file too, so it imports nothing but Node.
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"

export interface FoundProcess {
  readonly pid: number
  readonly command: string
}

/** What a command prints, also when it fails: both tools do when one process has just ended. */
function printed(command: string, args: ReadonlyArray<string>): string {
  try {
    return execFileSync(command, args, {
      // Not in a folder that is being looked at.
      cwd: "/",
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    })
  } catch (error) {
    if (error instanceof Error && "stdout" in error && typeof error.stdout === "string")
      return error.stdout
    throw error
  }
}

/** Reads something of a process, or undefined when it has ended or is another user's. */
function ofProcess<A>(read: () => A): A | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/** Each process of this user, with its working folder. */
function workingFolders(): Map<number, string> {
  const folders = new Map<number, string>()
  if (process.platform === "linux") {
    for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      const folder = ofProcess(() => readlinkSync(`/proc/${pid}/cwd`))
      if (folder !== undefined) folders.set(Number(pid), folder.replace(/ \(deleted\)$/, ""))
    }
  } else {
    let pid = 0
    const user = String(process.getuid?.())
    for (const line of printed("lsof", ["-a", "-d", "cwd", "-u", user, "-Fpn"]).split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1))
      if (line.startsWith("n")) folders.set(pid, line.slice(1))
    }
  }
  // "Nothing is left" is only worth something from a list that is there.
  if (!folders.has(process.pid)) throw new Error("Could not list the processes of this machine.")
  return folders
}

/** The arguments of some processes. One that has ended has none. */
function commands(pids: ReadonlyArray<number>): Map<number, string> {
  if (!pids.length) return new Map()
  if (process.platform === "linux") {
    return new Map(
      pids.flatMap((pid) => {
        const command = ofProcess(() => readFileSync(`/proc/${pid}/cmdline`, "utf8"))
        return command ? [[pid, command.replaceAll("\0", " ").trim()] as const] : []
      })
    )
  }
  return new Map(
    printed("/bin/ps", ["-ww", "-o", "pid=,command=", "-p", pids.join(",")])
      .split("\n")
      .flatMap((line) => {
        const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? []
        return pid && command ? [[Number(pid), command] as const] : []
      })
  )
}

/**
 * The processes that work in a folder or below it. Whatever an agent starts
 * inherits its working folder, however it detaches itself.
 */
export function processesIn(folder: string): FoundProcess[] {
  const found = [...workingFolders()].flatMap(([pid, at]) =>
    at === folder || at.startsWith(`${folder}/`) ? [pid] : []
  )
  return [...commands(found)].map(([pid, command]) => ({ pid, command }))
}

/**
 * The environment of a process, or undefined when it has ended. Empty when it
 * does not show it, as with macOS's own programs. It holds secrets: never print
 * it.
 */
function environmentOf(pid: number): string | undefined {
  if (process.platform === "linux")
    return ofProcess(() => readFileSync(`/proc/${pid}/environ`, "utf8").replaceAll("\0", " "))
  const shown = (...more: ReadonlyArray<string>) =>
    printed("/bin/ps", ["-ww", ...more, "-o", "command=", "-p", String(pid)]).trim()
  // It comes after the arguments, and those can say anything.
  const command = shown()
  const both = shown("-E")
  if (!command || !both) return undefined
  return both.startsWith(command) ? both.slice(command.length) : ""
}

/**
 * Whether a process belongs to a hook or a plugin of the engineer's Claude
 * Code. Those outlive a session, and can serve others. True for one that has
 * ended in the meantime.
 */
export function isHook({ pid }: FoundProcess): boolean {
  const environment = environmentOf(pid)
  return environment === undefined || /(?:^| )CLAUDE_(?:PROJECT_DIR|PLUGIN_ROOT)=/.test(environment)
}

/**
 * Whether a process is certain to be of a session: it has the Agent Manager's
 * mark. For cleaning up only. An assertion that went by it would check the mark
 * against itself.
 */
export const isOfSession =
  (sessionId: string) =>
  (found: FoundProcess): boolean =>
    !isHook(found) && ` ${environmentOf(found.pid)} `.includes(` KUNKODO_SESSION=${sessionId} `)
