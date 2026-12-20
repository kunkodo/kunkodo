import { randomUUID } from "node:crypto"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

/**
 * Writes the file readable only by its owner, whether or not it exists. A
 * mode given to `writeFileSync` applies only to a file it creates, so the
 * contents go to a new private file beside it, which then replaces it.
 */
export function writePrivateFile(path: string, contents: string): void {
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true })
  const temporary = join(folder, `.${basename(path)}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 })
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}
