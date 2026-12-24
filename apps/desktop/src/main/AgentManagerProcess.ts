import {
  type DataDirectoryNotOurs,
  ensurePrivateDirectory,
  openPrivateAppend,
  PrivateFileNotOurs
} from "@kunkodo/data-directory"
import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { closeSync } from "node:fs"
import { DesktopConfig, type LocalService, serviceName } from "./DesktopConfig.ts"

/** The Agent Manager could not be started at all. */
export class CannotStartAgentManager extends Schema.TaggedError<
  CannotStartAgentManager,
  { readonly brand: unique symbol }
>()("CannotStartAgentManager", {
  path: Schema.String,
  service: Schema.optionalKey(Schema.Literals(["agent-manager", "workstream-coordinator"])),
  cause: Schema.optional(Schema.Defect())
}) {
  override get message() {
    return `The ${serviceName(this.service ?? "agent-manager")} could not be started, with its output to ${this.path}.`
  }
}

/** One Agent Manager that this app started. */
export interface Started {
  readonly pid: number | undefined
  /** Whether it has exited, as when it could not take the port or the database. */
  readonly exited: () => boolean
}

export type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnOptions
) => ChildProcess

/**
 * The Coordinator's own settings, which the Agent Manager never gets. Where the
 * forges are for tests (`KUNKODO_FORGE_LOOPBACK_ORIGINS`) is for both, since a
 * workflow writes from the Agent Manager (workflows 0021).
 */
const coordinatorSettings = new Set([
  "KUNKODO_COORDINATOR_ALLOWED_ORIGINS",
  "KUNKODO_COORDINATOR_DATABASE_URL",
  "KUNKODO_ENGINEER_NAME",
  "KUNKODO_FORGE_POLL_INTERVAL"
])

/**
 * What a local service is started with: this app's environment, without
 * Electron's own settings for this process or an inherited Agent Manager port
 * (only the Agent Manager is given one), without the Coordinator's own
 * settings for the Agent Manager, without an inherited address of a joined
 * Coordinator, since the page and the Agent Manager use one and the app says
 * which, and with its data root and ports,
 * and the PATH that the packaged app found for it (`LoginShellPath.ts`).
 * `ELECTRON_RUN_AS_NODE` makes Electron's binary a plain Node, the one that
 * Electron bundles (decision 0025).
 */
export const environmentFor = (
  environment: Readonly<Record<string, string | undefined>>,
  {
    dataRoot,
    port,
    service,
    coordinatorPort
  }: Pick<typeof DesktopConfig.Service, "dataRoot" | "port" | "service" | "coordinatorPort">,
  path?: string,
  joinedCoordinator?: { readonly url: string; readonly machineId: string }
): Record<string, string> => {
  const kept: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment)) {
    if (
      value === undefined ||
      name.startsWith("ELECTRON_") ||
      name === "KUNKODO_AGENT_MANAGER_PORT" ||
      name === "KUNKODO_COORDINATOR_URL" ||
      name === "KUNKODO_COORDINATOR_WORKFLOW_MACHINE" ||
      (service === "agent-manager" && coordinatorSettings.has(name))
    )
      continue
    kept[name] = value
  }
  return {
    ...kept,
    ...(path === undefined ? {} : { PATH: path }),
    ELECTRON_RUN_AS_NODE: "1",
    KUNKODO_DATA_DIR: dataRoot,
    KUNKODO_COORDINATOR_PORT: String(coordinatorPort),
    ...(service === "agent-manager"
      ? {
          KUNKODO_AGENT_MANAGER_PORT: String(port),
          ...(joinedCoordinator === undefined
            ? {}
            : {
                KUNKODO_COORDINATOR_URL: joinedCoordinator.url,
                KUNKODO_COORDINATOR_WORKFLOW_MACHINE: joinedCoordinator.machineId
              })
        }
      : {})
  }
}

/**
 * Closes every file descriptor but the three of stdio, then runs the command
 * in the arguments. On Linux, Chromium opens most of its files and sockets
 * without close-on-exec, since its own way of starting processes closes them,
 * and Node's does not: without this, the Agent Manager would hold the app's
 * caches, sockets and pipes open for as long as it runs, such as the pipes of
 * whatever started the app. macOS closes them by itself (Node starts children
 * with `POSIX_SPAWN_CLOEXEC_DEFAULT` there), and Windows passes on only the
 * handles that it is given.
 */
export const closeInheritedIn = (folder: string) =>
  // Past stdio only, and only what is still open: the folder's own listing is
  // closed by the time the loop runs. Nothing is redirected around the loop,
  // since bash would keep a copy of stderr there, which the loop then closes.
  `for fd in ${folder}/*; do n=\${fd##*/}; case "$n" in 0|1|2) ;; *) if [ -e "$fd" ]; then eval "exec $n>&-"; fi ;; esac; done; exec "$@"`
const closeInherited = closeInheritedIn("/proc/$$/fd")

/**
 * How to run Electron's binary on a program with nothing of the app's open:
 * through bash, which can close descriptors past 9, where Linux needs it, and
 * directly elsewhere, or where there is no bash.
 */
export const launcherFor = (
  platform: NodeJS.Platform,
  bash: string | undefined,
  execPath: string,
  program: string,
  service: LocalService = "agent-manager"
): { readonly command: string; readonly args: ReadonlyArray<string> } =>
  platform === "linux" && bash !== undefined
    ? { command: bash, args: ["-c", closeInherited, `kunkodo-${service}`, execPath, program] }
    : { command: execPath, args: [program] }

/**
 * Starts the local service that this app brings, as a process of its own run
 * by Electron's Node, so that it outlives the app (client decision 0002):
 * detached, in a process group of its own, with nothing tying it to the app.
 * Its output goes to a log in its data directory, which only the engineer can
 * read, as the token next to it.
 */
export class AgentManagerProcess extends Context.Service<
  AgentManagerProcess,
  {
    readonly start: Effect.Effect<
      Started,
      CannotStartAgentManager | DataDirectoryNotOurs | PrivateFileNotOurs
    >
  }
>()("kunkodo/desktop/AgentManagerProcess") {
  static readonly layerWith = (
    spawn: Spawn,
    {
      execPath,
      environment,
      platform,
      bash,
      path,
      joinedCoordinator
    }: {
      /** Electron's binary. */
      readonly execPath: string
      readonly environment: Readonly<Record<string, string | undefined>>
      readonly platform: NodeJS.Platform
      /** Bash's path, where there is one. */
      readonly bash: string | undefined
      /**
       * The Agent Manager's PATH, found once, at its first start; without it,
       * the app's own.
       */
      readonly path?: Effect.Effect<string> | undefined
      readonly joinedCoordinator?: () =>
        | { readonly url: string; readonly machineId: string }
        | undefined
    }
  ) =>
    Layer.effect(
      AgentManagerProcess,
      Effect.gen(function* () {
        const config = yield* DesktopConfig
        const fs = yield* FileSystem.FileSystem
        const cannot = (cause?: unknown) =>
          new CannotStartAgentManager({ path: config.logFile, service: config.service, cause })
        // Once: asking a login shell can take a while, and a restart needs no
        // new answer.
        const agentPath = path === undefined ? undefined : yield* Effect.cached(path)

        const start = Effect.gen(function* () {
          yield* ensurePrivateDirectory(config.serviceDir).pipe(
            Effect.catchTag("PlatformError", (cause) => Effect.fail(cannot(cause))),
            Effect.provideService(FileSystem.FileSystem, fs)
          )
          const found = agentPath === undefined ? undefined : yield* agentPath
          return yield* Effect.try({
            try: () => {
              // Never through a link, and private: it can say what the agents did.
              const output = openPrivateAppend(config.logFile)
              try {
                const { command, args } = launcherFor(
                  platform,
                  bash,
                  execPath,
                  config.program,
                  config.service
                )
                const child = spawn(command, args, {
                  cwd: config.serviceDir,
                  env: environmentFor(environment, config, found, joinedCoordinator?.()),
                  detached: true,
                  stdio: ["ignore", output, output],
                  windowsHide: true
                })
                let exited = false
                child.on("exit", () => {
                  exited = true
                })
                // Reported by `exited`, and by the Agent Manager not answering.
                child.on("error", () => {
                  exited = true
                })
                child.unref()
                return { pid: child.pid, exited: () => exited }
              } finally {
                closeSync(output)
              }
            },
            catch: (cause) => (cause instanceof PrivateFileNotOurs ? cause : cannot(cause))
          })
        }).pipe(Effect.withSpan("AgentManagerProcess.start"))

        return AgentManagerProcess.of({ start })
      })
    )
}
