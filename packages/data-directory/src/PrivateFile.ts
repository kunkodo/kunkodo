import { Effect, FileSystem, Option, Schema } from "effect"
import { join } from "node:path"
import { platform } from "node:process"
import { ensurePrivateDirectory } from "./ClientTokenFile.ts"

/**
 * A file in a service's data directory that holds secrets of its own, such as
 * the Coordinator's tokens for GitHub and Gitea (events-integrations 0004):
 * readable by the engineer's own user alone, as the client token is. Written
 * beside itself and moved into place, private from its first byte; never read
 * or written through a link.
 */

const privateFile = 0o600
const ownerOnly = 0o077
/** As `ClientTokenFile`'s: Windows has no such modes. */
const isPrivate = (mode: number) => platform === "win32" || (mode & ownerOnly) === 0

/** The most a private file may hold: it is read whole. */
const maxBytes = 1024 * 1024

export class PrivateFileError extends Schema.TaggedError<
  PrivateFileError,
  { readonly brand: unique symbol }
>()("PrivateFileError", {
  path: Schema.String,
  problem: Schema.Literals(["unreadable", "unwritable", "too_large"]),
  cause: Schema.optional(Schema.Defect())
}) {
  // Never what the file holds.
  override get message() {
    switch (this.problem) {
      case "unreadable":
        return `${this.path} cannot be read. Check that it is a file of your own and not a link.`
      case "unwritable":
        return `${this.path} cannot be written. Check that its folder is your own.`
      case "too_large":
        return `${this.path} is larger than Kunkodo writes it.`
    }
  }
}

/**
 * The text of a private file, or none when there is no file. A link, or what
 * is not a file, is refused. A file that others could read is closed to them,
 * with a warning: what it holds may have been seen.
 */
export const readPrivateFile = Effect.fn("readPrivateFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const unreadable = (cause?: unknown) =>
    new PrivateFileError({ path, problem: "unreadable", cause })
  const found = yield* fs
    .lstat(path)
    .pipe(
      Effect.catchTag("PlatformError", (cause) =>
        cause.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(unreadable(cause))
      )
    )
  if (found === undefined) return undefined
  if (found.type !== "File") return yield* unreadable()
  return yield* Effect.gen(function* () {
    const file = yield* fs.open(path, { flag: "r", noFollow: platform !== "win32" })
    const opened = yield* file.stat
    if (opened.type !== "File") return yield* unreadable()
    if (Number(opened.size) > maxBytes) {
      return yield* new PrivateFileError({ path, problem: "too_large" })
    }
    if (!isPrivate(opened.mode)) {
      yield* fs.chmod(path, privateFile)
      yield* Effect.logWarning(
        `Other users of this machine could read ${path}. It is closed to them now.`
      )
    }
    const bytes = Option.getOrElse(yield* file.readAlloc(maxBytes + 1), () => new Uint8Array())
    if (bytes.length > maxBytes) {
      return yield* new PrivateFileError({ path, problem: "too_large" })
    }
    return new TextDecoder().decode(bytes)
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", (cause) => Effect.fail(unreadable(cause)))
  )
})

/**
 * Writes a private file whole, with mode 0600, in a private directory: beside
 * it first, then moved into place, so a reader sees the old text or the new.
 * Text longer than a private file is read whole is refused; a draft left by a
 * failure is removed. One writer at a time per file: the caller sees to that.
 */
export const writePrivateFile = Effect.fn("writePrivateFile")(function* (
  directory: string,
  name: string,
  text: string
) {
  const fs = yield* FileSystem.FileSystem
  const path = join(directory, name)
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return yield* new PrivateFileError({ path, problem: "too_large" })
  }
  const unwritable = (cause: unknown) =>
    new PrivateFileError({ path, problem: "unwritable", cause })
  yield* ensurePrivateDirectory(directory).pipe(Effect.mapError(unwritable))
  const draft = `${path}.new`
  yield* Effect.gen(function* () {
    yield* fs.remove(draft, { force: true })
    yield* fs.writeFileString(draft, text, { flag: "wx", mode: privateFile })
    yield* fs.rename(draft, path)
  }).pipe(
    Effect.tapError(() =>
      // Best effort: the failure that matters is the write's.
      fs.remove(draft, { force: true }).pipe(Effect.ignore({ log: true }))
    ),
    Effect.mapError(unwritable)
  )
})
