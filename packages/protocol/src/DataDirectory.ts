import { Config } from "effect"
import envPaths from "env-paths"
import { dirname, join } from "node:path"
import { platform } from "node:process"

/**
 * Where Kunkodo's services keep their data (decision 0031). Node-only, so
 * it is a separate entry point (`@kunkodo/protocol/DataDirectory`) that
 * browser bundles never load. It lives here because both services already
 * depend on this package and the on-disk layout is a contract between them,
 * like the wire contract.
 */

/** Each service's folder under the Kunkodo data root. */
export type Service = "agent-manager" | "workstream-coordinator"

/**
 * The operating system's app-data location for Kunkodo, from `env-paths`
 * with its `-nodejs` suffix turned off, so it matches Electron's
 * `app.getPath("userData")`:
 *
 * - macOS: `~/Library/Application Support/Kunkodo`
 * - Linux: `$XDG_DATA_HOME/kunkodo` (default `~/.local/share/kunkodo`)
 * - Windows: `%APPDATA%\Kunkodo`
 *
 * `env-paths` puts Windows data under `%LOCALAPPDATA%\<name>\Data`, so on
 * Windows this takes the parent of its roaming `config` path instead.
 */
export const defaultDataRoot = (): string => {
  switch (platform) {
    case "darwin":
      return envPaths("Kunkodo", { suffix: "" }).data
    case "win32":
      return dirname(envPaths("Kunkodo", { suffix: "" }).config)
    default:
      return envPaths("kunkodo", { suffix: "" }).data
  }
}

/**
 * A service's data directory: `<root>/<service>`, where the root is
 * `KUNKODO_DATA_DIR` if set, and {@link defaultDataRoot} otherwise.
 */
export const dataDirectory = (service: Service): Config.Config<string> =>
  Config.String("KUNKODO_DATA_DIR").pipe(
    Config.withDefault(defaultDataRoot()),
    Config.map((root) => join(root, service))
  )
