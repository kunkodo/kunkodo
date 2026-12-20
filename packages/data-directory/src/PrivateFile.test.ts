import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Logger } from "effect"
import { chmodSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { platform } from "node:process"
import { readPrivateFile, writePrivateFile } from "./PrivateFile.ts"

const newDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return join(yield* fs.makeTempDirectoryScoped(), "data", "workstream-coordinator")
})

const posix = platform !== "win32"

describe("private files", () => {
  it.effect("writes a file only its owner can read, and reads it back", () =>
    Effect.gen(function* () {
      const directory = yield* newDirectory
      const path = join(directory, "secrets.json")
      assert.isUndefined(yield* readPrivateFile(path))
      yield* writePrivateFile(directory, "secrets.json", "first")
      yield* writePrivateFile(directory, "secrets.json", "second")
      assert.strictEqual(yield* readPrivateFile(path), "second")
      if (posix) {
        assert.strictEqual(statSync(path).mode & 0o777, 0o600)
        assert.strictEqual(statSync(directory).mode & 0o777, 0o700)
      }
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect.skipIf(!posix)("closes a file others could read, and refuses a link", () =>
    Effect.gen(function* () {
      const directory = yield* newDirectory
      yield* writePrivateFile(directory, "secrets.json", "kept")
      const path = join(directory, "secrets.json")
      chmodSync(path, 0o644)
      const lines: Array<string> = []
      const logger = Logger.make(({ message }) => void lines.push(String(message)))
      const read = yield* readPrivateFile(path).pipe(Effect.provide(Logger.layer([logger])))
      assert.strictEqual(read, "kept")
      assert.strictEqual(statSync(path).mode & 0o777, 0o600)
      assert.match(lines.join("\n"), /could read/)
      assert.notInclude(lines.join("\n"), "kept")

      const elsewhere = join(directory, "elsewhere")
      writeFileSync(elsewhere, "theirs", { mode: 0o600 })
      const link = join(directory, "link.json")
      symlinkSync(elsewhere, link)
      const refused = yield* readPrivateFile(link).pipe(Effect.flip)
      assert.deepInclude(refused, { _tag: "PrivateFileError", problem: "unreadable" })
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("refuses more than it reads, and leaves no draft behind a failure", () =>
    Effect.gen(function* () {
      const directory = yield* newDirectory
      const fs = yield* FileSystem.FileSystem
      const tooLarge = yield* writePrivateFile(
        directory,
        "big.json",
        "x".repeat(1024 * 1024 + 1)
      ).pipe(Effect.flip)
      assert.deepInclude(tooLarge, { _tag: "PrivateFileError", problem: "too_large" })
      assert.isFalse(yield* fs.exists(join(directory, "big.json")))
      // A directory in the file's place: the move fails after the draft is written.
      yield* fs.makeDirectory(join(directory, "taken.json", "inside"), { recursive: true })
      const refused = yield* writePrivateFile(directory, "taken.json", "text").pipe(Effect.flip)
      assert.deepInclude(refused, { _tag: "PrivateFileError", problem: "unwritable" })
      assert.isFalse(yield* fs.exists(join(directory, "taken.json.new")))
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
