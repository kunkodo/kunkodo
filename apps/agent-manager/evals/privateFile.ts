import { randomUUID } from "node:crypto"
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
  // Created here, exclusively, before anything can fail: only a file this call
  // made is ever removed.
  const file = openSync(temporary, "wx", 0o600)
  try {
    try {
      writeFileSync(file, contents)
    } finally {
      closeSync(file)
    }
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}
