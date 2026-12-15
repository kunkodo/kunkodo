import { AgentError, type AgentKind, type SessionId } from "@kunkodo/protocol"
import { Config, Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import { agentEnvironment } from "./AgentEnvironment.ts"
import { type AgentProcessOptions, endLeftovers } from "./AgentProcess.ts"

export interface CliSpec {
  readonly agent: AgentKind
  /** What the user knows it as. */
  readonly name: string
  readonly command: string
  /** The setting that replaces the search, an absolute path. */
  readonly variable: string
  /** Folders inside the home folder where only this CLI is installed. */
  readonly folders: ReadonlyArray<string>
  /** Finds the version, as its first group, in what `--version` prints. */
  readonly version: RegExp
}

const run = promisify(execFile)

const exited = Schema.is(Schema.Struct({ code: Schema.Int, stdout: Schema.String }))

/**
 * Runs a CLI for a short answer, whatever code it exits with. The answer can
 * name the account: never log it.
 */
export const runCli = (spec: CliSpec, path: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      try {
        const env = agentEnvironment()
        const { stdout } = await run(path, args, { env, signal, timeout: 10000, encoding: "utf8" })
        return { code: 0, stdout }
      } catch (error) {
        if (exited(error)) return { code: error.code, stdout: error.stdout }
        throw error
      }
    },
    catch: () => new AgentError({ agent: spec.agent, message: `Could not check ${spec.name}.` })
  })

/** `AgentDriver.endLeftovers` for a CLI. */
export const endLeftoversOf =
  ({ agent, name }: CliSpec, options?: AgentProcessOptions) =>
  (sessionId: SessionId) =>
    endLeftovers(sessionId, options).pipe(
      Effect.mapError(
        () =>
          new AgentError({
            agent,
            message: `Could not confirm that everything ${name} left running in this session has ended. The Agent Manager's log says more.`
          })
      )
    )

/** Compares dotted version numbers. One that is not all numbers never passes. */
export function atLeast(version: string, required: string) {
  const parts = version.split(".").map(Number)
  for (const [index, min] of required.split(".").map(Number).entries()) {
    const actual = parts[index]
    if (actual === undefined || !Number.isInteger(actual)) return false
    if (actual !== min) return actual > min
  }
  return true
}

export function candidates(spec: CliSpec, override: string, path: string, home: string) {
  if (override) return [override]
  // Never search relative to a project checkout.
  return [
    ...new Set(
      [
        ...path.split(delimiter),
        join(home, ".local/bin"),
        ...spec.folders.map((folder) => join(home, folder)),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        join(home, ".npm-global/bin"),
        join(home, ".volta/bin"),
        join(home, ".local/share/mise/shims")
      ]
        .filter(isAbsolute)
        .map((dir) => join(dir, spec.command))
    )
  ]
}

const setting = (spec: CliSpec, name: string) =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Effect.mapError(
      () => new AgentError({ agent: spec.agent, message: `Invalid ${spec.name} configuration.` })
    )
  )

/** The first installed CLI that runs, or undefined when there is none. */
export const findCli = Effect.fn("findCli")(function* (spec: CliSpec) {
  const failed = (message: string) => new AgentError({ agent: spec.agent, message })
  const override = yield* setting(spec, spec.variable)
  const search = yield* setting(spec, "PATH")
  if (override && !isAbsolute(override)) return yield* failed(`${spec.variable} must be absolute.`)
  let broken = false
  for (const path of candidates(spec, override, search, homedir())) {
    const found = yield* Effect.tryPromise(async () => {
      await access(path, constants.X_OK)
      return (await stat(path)).isFile()
    }).pipe(Effect.orElseSucceed(() => false))
    if (!found) continue
    const printed = yield* runCli(spec, path, ["--version"]).pipe(
      Effect.map(({ code, stdout }) => (code === 0 ? stdout : "")),
      Effect.orElseSucceed(() => "")
    )
    const version = spec.version.exec(printed)?.[1]
    if (version) return { path, version }
    // A version manager leaves a shim on PATH even for a tool it has no
    // version of. The CLI can still be installed somewhere else.
    broken = true
  }
  if (broken) return yield* failed(`${spec.name} was found but does not run.`)
  return undefined
})
