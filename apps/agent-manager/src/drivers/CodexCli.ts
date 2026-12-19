import type { AgentError, SessionId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { constants } from "node:fs"
import { access, readdir } from "node:fs/promises"
import { dirname, join, resolve as absolute } from "node:path"
import type { AgentDriver } from "../AgentDriver.ts"
import { type CliSpec, endLeftoversOf, findCli } from "./AgentCli.ts"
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
  /** The environment variables that mark what this process starts. */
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
  /** Without a session for a look at the login only. */
  readonly start: (path: string, cwd: string, sessionId?: SessionId) => CodexProcess
  readonly endLeftovers: AgentDriver["endLeftovers"]
  /**
   * Whether everything Codex keeps about past threads can be read. It says
   * "not found" for one that is only out of reach for now, such as in a home
   * folder that is not mounted yet. Such a thread is not lost.
   */
  readonly threadsReadable: (codexHome: string) => Effect.Effect<boolean>
  /**
   * The folders with execpolicy rules that Codex would load for a thread in
   * `cwd`: its own home's `rules`, and `.codex/rules` in `cwd` and the folders
   * above it. A folder that cannot be read counts as one with rules.
   */
  readonly rulesFolders: (codexHome: string, cwd: string) => Effect.Effect<ReadonlyArray<string>>
}

const hasRules = async (folder: string): Promise<boolean> => {
  try {
    return (await readdir(folder)).some((name) => name.endsWith(".rules"))
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code
    // None there. Anything else is not proof that there are none.
    return code !== "ENOENT" && code !== "ENOTDIR"
  }
}

export const rulesFolders: CodexCli["rulesFolders"] = (codexHome, cwd) =>
  Effect.promise(async () => {
    const folders = [join(codexHome, "rules")]
    for (let at = absolute(cwd); ; at = dirname(at)) {
      folders.push(join(at, ".codex", "rules"))
      if (dirname(at) === at) break
    }
    const found: Array<string> = []
    for (const folder of folders) if (await hasRules(folder)) found.push(folder)
    return found
  })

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
  rulesFolders,
  endLeftovers: endLeftoversOf(codexCli),
  start: (path, cwd, sessionId) => {
    const { child, end, marks } = startAgentProcess(
      { command: path, args: ["app-server"], cwd, env: agentEnvironment() },
      sessionId
    )
    return {
      mark: marks,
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
