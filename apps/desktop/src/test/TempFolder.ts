// A folder of the test's own, removed at its end. Only the tests import this.
import { Effect } from "effect"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export const temporaryFolder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "kunkodo-desktop-")))),
  (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true }))
)
