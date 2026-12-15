import type { AgentError } from "@kunkodo/protocol"
import { Effect } from "effect"
import { constants } from "node:fs"
import { access, readdir } from "node:fs/promises"
import { join } from "node:path"
import { type CliSpec, findCli } from "./AgentCli.ts"
import { agentEnvironment } from "./AgentEnvironment.ts"
import { startAgentProcess } from "./AgentProcess.ts"
import type { CodexWire } from "./CodexRpc.ts"

export const requiredVersion = "0.177.4"
export const codexCli: CliSpec = {
  agent: "codex",
  name: "Codex",
  command: "codex",
  variable: "KUNKODO_CODEX_PATH",
  folders: [],
  version: /^codex-cli (\d+\.\d+\.\d+)(?:[\s-]|$)/m
}

export interface CodexProcess extends CodexWire {
  /** The environment variable that marks what this process starts. */
  readonly mark: Readonly<Record<string, string>>
  /** Ends it, and everything it started, within seconds. */
  readonly end: Effect.Effect<void>
}

/** What the driver needs from the machine. Tests use a fake. */
export interface CodexCli {
  readonly find: Effect.Effect<
    { readonly path: string; readonly version: string } | undefined,
    AgentError
  >
  readonly start: (path: string, cwd: string) => CodexProcess
  /**
   * Whether everything Codex keeps about past threads can be read. It says
   * "not found" for one that is only out of reach for now, such as in a home
   * folder that is not mounted yet. Such a thread is not lost.
   */
  readonly threadsReadable: (codexHome: string) => Effect.Effect<boolean>
}

const folderReadable = async (folder: string): Promise<void> => {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    // Threads are in folders by date: sessions/2026/12/14/rollout-….jsonl.
    await (entry.isDirectory() ? folderReadable(path) : access(path, constants.R_OK))
  }
}

export const threadsReadable: CodexCli["threadsReadable"] = (codexHome) =>
  Effect.tryPromise(() => folderReadable(join(codexHome, "sessions"))).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )

export const installedCodex: CodexCli = {
  find: findCli(codexCli),
  threadsReadable,
  start: (path, cwd) => {
    const { child, end, mark } = startAgentProcess({
      command: path,
      args: ["app-server"],
      cwd,
      env: agentEnvironment()
    })
    return {
      mark,
      output: child.stdout,
      write: (text) =>
        new Promise((resolve, reject) => {
          child.stdin.write(text, (error) => (error ? reject(error) : resolve()))
        }),
      // Codex ends by itself once its input ends.
      end: end().pipe(
        Effect.timeout("15 seconds"),
        Effect.catch(() => Effect.logWarning("Could not confirm that Codex has ended."))
      )
    }
  }
}
