import { AgentError, type AgentStatus } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { constants } from "node:fs"
import { access, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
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
 * Whether everything the CLI keeps about past conversations can be read. It
 * says "not found" for one that is only out of reach for now: in a home folder
 * that is not mounted yet, or in a folder it may not read. Such a conversation
 * is not lost.
 */
export const transcriptsReadable = (
  nativeSessionId: string,
  configFolder = agentEnvironment().CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
) =>
  Effect.tryPromise(async () => {
    const projects = join(configFolder, "projects")
    const name = nativeSessionId + ".jsonl"
    for (const entry of await readdir(projects, { withFileTypes: true })) {
      if (entry.isFile()) continue
      const folder = join(projects, entry.name)
      if ((await readdir(folder)).includes(name)) await access(join(folder, name), constants.R_OK)
    }
    return true
  }).pipe(Effect.orElseSucceed(() => false))
