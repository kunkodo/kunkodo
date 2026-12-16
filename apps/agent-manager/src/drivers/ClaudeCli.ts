import { AgentError, type AgentStatus } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { constants } from "node:fs"
import { access, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { atLeast, type CliSpec, findCli, runCli } from "./AgentCli.ts"
import { agentEnvironment } from "./AgentEnvironment.ts"

export const requiredVersion = "2.1.326"
export const claudeCli: CliSpec = {
  agent: "claude",
  name: "Claude Code",
  command: "claude",
  variable: "KUNKODO_CLAUDE_PATH",
  folders: [".claude/local"],
  version: /^(\d+\.\d+\.\d+)(?:\s|$)/m
}
// The CLI gives these only to hooks, plugins and their MCP servers. What has
// one is the engineer's own, and is never signalled (`AgentProcessOptions`).
export const hookVariables = ["CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT"]
export const claudeError = (message: string) => new AgentError({ agent: "claude", message })
export const supported = (version: string) => atLeast(version, requiredVersion)

// The answer also names the account. Decode only what AgentStatus reports.
const Login = Schema.fromJsonString(
  Schema.Struct({
    loggedIn: Schema.Boolean,
    subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String))
  })
)

export const status: Effect.Effect<AgentStatus, AgentError> = Effect.gen(function* () {
  const found = yield* findCli(claudeCli)
  if (!found) return { found: false as const, loggedIn: false as const, requiredVersion }
  const info = { found: true as const, ...found, requiredVersion }
  if (!supported(found.version)) return { ...info, loggedIn: false }
  // It exits 1 when logged out, still with a JSON answer.
  const { stdout } = yield* runCli(claudeCli, found.path, ["auth", "status", "--json"])
  const login = yield* Schema.decodeEffect(Login)(stdout).pipe(
    Effect.mapError(() => claudeError("Could not determine Claude Code login status."))
  )
  return {
    ...info,
    loggedIn: login.loggedIn,
    ...(login.loggedIn && login.subscriptionType ? { plan: login.subscriptionType } : {})
  }
})

/**
 * How many transcripts of a conversation the CLI has, or undefined when they
 * cannot all be read. It says "not found" also for one that is only out of
 * reach for now, in a home folder that is not mounted yet or a folder it may
 * not read, and for one it has twice. Such a conversation is not lost.
 *
 * The CLI takes a relative `CLAUDE_CONFIG_DIR` from the folder it runs in, so
 * from the session's, not from the Agent Manager's.
 */
export const findTranscripts = (
  nativeSessionId: string,
  cwd: string,
  configFolder = agentEnvironment().CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
) =>
  Effect.tryPromise(async () => {
    const projects = join(resolve(await realpath(cwd), configFolder), "projects")
    const name = nativeSessionId + ".jsonl"
    let count = 0
    for (const entry of await readdir(projects, { withFileTypes: true })) {
      if (entry.isFile()) continue
      const folder = join(projects, entry.name)
      if (!(await readdir(folder)).includes(name)) continue
      await access(join(folder, name), constants.R_OK)
      count++
    }
    return count
  }).pipe(Effect.orElseSucceed(() => undefined))
