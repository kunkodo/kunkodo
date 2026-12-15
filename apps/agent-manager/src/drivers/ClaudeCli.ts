import { AgentError, type AgentStatus } from "@kunkodo/protocol"
import { Config, Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import { agentEnvironment } from "./AgentEnvironment.ts"

export const requiredVersion = "2.1.326"
const run = promisify(execFile)
export const claudeError = (message: string) => new AgentError({ agent: "claude", message })

export function supported(version: string) {
  const parts = version.split(".").map(Number)
  for (const [index, min] of requiredVersion.split(".").map(Number).entries()) {
    const actual = parts[index]
    if (actual === undefined || !Number.isInteger(actual)) return false
    if (actual !== min) return actual > min
  }
  return true
}

export function candidates(override: string, path: string, home: string) {
  if (override) return [override]
  // Never search relative to a project checkout.
  return [
    ...new Set(
      [
        ...path.split(delimiter),
        join(home, ".local/bin"),
        join(home, ".claude/local"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        join(home, ".npm-global/bin"),
        join(home, ".volta/bin"),
        join(home, ".local/share/mise/shims")
      ]
        .filter(isAbsolute)
        .map((dir) => join(dir, "claude"))
    )
  ]
}

// The answer also names the account. Decode only what AgentStatus reports.
const Login = Schema.fromJsonString(
  Schema.Struct({
    loggedIn: Schema.Boolean,
    subscriptionType: Schema.optionalKey(Schema.NullOr(Schema.String))
  })
)

const probe = Effect.fn("ClaudeCli.probe")(function* (path: string, args: string[]) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      try {
        return (
          await run(path, args, {
            env: agentEnvironment(),
            signal,
            timeout: 10000,
            encoding: "utf8"
          })
        ).stdout
      } catch (error) {
        // auth status exits 1 when logged out, still with a JSON answer.
        if (
          args[0] === "auth" &&
          error instanceof Error &&
          "code" in error &&
          error.code === 1 &&
          "stdout" in error &&
          typeof error.stdout === "string"
        )
          return error.stdout
        throw error
      }
    },
    catch: () => claudeError("Could not check Claude Code.")
  })
})

export const status: Effect.Effect<AgentStatus, AgentError> = Effect.gen(function* () {
  const override = yield* Config.String("KUNKODO_CLAUDE_PATH").pipe(
    Config.withDefault(""),
    Effect.mapError(() => claudeError("Invalid Claude Code configuration."))
  )
  const search = yield* Config.String("PATH").pipe(
    Config.withDefault(""),
    Effect.mapError(() => claudeError("Invalid Claude Code configuration."))
  )
  if (override && !isAbsolute(override))
    return yield* claudeError("KUNKODO_CLAUDE_PATH must be absolute.")
  let broken = false
  for (const path of candidates(override, search, homedir())) {
    const found = yield* Effect.tryPromise({
      try: async () => {
        await access(path, constants.X_OK)
        return (await stat(path)).isFile()
      },
      catch: () => claudeError("Claude Code is not executable.")
    }).pipe(Effect.orElseSucceed(() => false))
    if (!found) continue
    const printed = yield* probe(path, ["--version"]).pipe(Effect.orElseSucceed(() => ""))
    const version = /^(\d+\.\d+\.\d+)(?:\s|$)/m.exec(printed)?.[1]
    if (!version) {
      // A version manager leaves a shim on PATH even for a tool it has no
      // version of. Claude Code can still be installed somewhere else.
      broken = true
      continue
    }
    const info = { found: true as const, path, version, requiredVersion }
    if (!supported(version)) return { ...info, loggedIn: false }
    const login = yield* Schema.decodeEffect(Login)(
      yield* probe(path, ["auth", "status", "--json"])
    ).pipe(Effect.mapError(() => claudeError("Could not determine Claude Code login status.")))
    return {
      ...info,
      loggedIn: login.loggedIn,
      ...(login.loggedIn && login.subscriptionType ? { plan: login.subscriptionType } : {})
    }
  }
  if (broken) return yield* claudeError("Claude Code was found but does not run.")
  return { found: false as const, loggedIn: false as const, requiredVersion }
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
