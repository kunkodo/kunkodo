import { defaultDataRoot } from "@kunkodo/data-directory"
import { Config, Context, Effect, Layer } from "effect"
import { join, resolve, sep } from "node:path"

/** What only the app knows of itself, at its start. */
export interface AppFacts {
  /** Whether it runs from an installer's package, or from the repository. */
  readonly packaged: boolean
  /** The Agent Manager that it brings: the built server's `main.js`. */
  readonly program: string
  /** That Agent Manager's version. An older one that answers is replaced. */
  readonly bundledVersion: string
}

/** The port that the Agent Manager listens on, unless told otherwise. */
export const defaultPort = 7420
/** Run from the repository, beside an installed app's Agent Manager. */
export const developmentPort = 7421

/**
 * Where the app keeps its data, and where it finds its Agent Manager, read
 * from the environment as the Agent Manager reads them:
 *
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root (decision 0031). The Agent
 *   Manager's folder is `agent-manager` in it, and the app's own is `desktop`,
 *   which holds Electron's data and the SQLite cache of the collections.
 * - `KUNKODO_AGENT_MANAGER_PORT`: its port on 127.0.0.1.
 *
 * Run from the repository (not packaged), the defaults are a data root and a
 * port of their own, so that a development build never runs its Agent
 * Manager, with its migrations, on the engineer's real data.
 */
export class DesktopConfig extends Context.Service<
  DesktopConfig,
  AppFacts & {
    readonly dataRoot: string
    readonly agentManagerDir: string
    readonly desktopDir: string
    /** The Agent Manager's output, when the app started it. */
    readonly logFile: string
    /** TanStack DB's SQLite store (client decision 0013). */
    readonly cacheFile: string
    readonly port: number
    /** `http://127.0.0.1:<port>`, never `localhost` (client decision 0012). */
    readonly url: string
  }
>()("kunkodo/desktop/DesktopConfig") {
  static readonly layer = (facts: AppFacts) =>
    Layer.effect(
      DesktopConfig,
      Effect.gen(function* () {
        const given = yield* Config.String("KUNKODO_DATA_DIR").pipe(
          Config.withDefault(
            facts.packaged ? defaultDataRoot() : `${defaultDataRoot()}-development`
          )
        )
        const port = yield* Config.Port("KUNKODO_AGENT_MANAGER_PORT").pipe(
          Config.withDefault(facts.packaged ? defaultPort : developmentPort)
        )
        // Once, as an absolute path: the Agent Manager starts in another folder.
        const dataRoot = resolve(given)
        const agentManagerDir = join(dataRoot, "agent-manager")
        const desktopDir = join(dataRoot, "desktop")
        return DesktopConfig.of({
          ...facts,
          dataRoot,
          agentManagerDir,
          desktopDir,
          logFile: join(agentManagerDir, "agent-manager.log"),
          cacheFile: join(desktopDir, "collections.sqlite"),
          port,
          url: `http://127.0.0.1:${port}`
        })
      })
    )
}

/**
 * A path in the app's archive, `app.asar`, as it is unpacked beside it
 * (`app.asar.unpacked`): only that folder of the path, never another that
 * merely contains the name.
 */
export const unpacked = (path: string): string =>
  path
    .split(sep)
    .map((part) => (part === "app.asar" ? "app.asar.unpacked" : part))
    .join(sep)
