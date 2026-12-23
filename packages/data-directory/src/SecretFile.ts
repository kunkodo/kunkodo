import { Effect, FileSystem, Option, Schema } from "effect"
import { platform } from "node:process"

/** For the owner alone: nothing for the group or for others. */
const ownerOnly = 0o077

/**
 * Windows has no such modes: Node reports every file there as open to all, and
 * cannot change that. A folder under `%APPDATA%` is the user's own by the
 * rights that it inherits, so nothing is checked or changed there.
 *
 * Elsewhere the mode is all that is looked at. It does not show an access
 * control list, which on macOS can give other users a file that its mode
 * denies them, and which a directory can pass on to what is made in it. The
 * default data directory, under the user's own `Library` or home, has none
 * that does. Who points `KUNKODO_DATA_DIR` elsewhere has to see to that.
 */
export const isPrivate = (mode: number) => platform === "win32" || (mode & ownerOnly) === 0

/** What is to hold Kunkodo's data is a link, or not a directory. */
export class DataDirectoryNotOurs extends Schema.TaggedError<
  DataDirectoryNotOurs,
  { readonly brand: unique symbol }
>()("DataDirectoryNotOurs", { path: Schema.String }) {
  override get message() {
    return `${this.path} is a link, or not a directory. Kunkodo follows no link to its data, since it changes who may read what is there: set KUNKODO_DATA_DIR to the directory itself.`
  }
}

/**
 * Whether the directory that a secret is read from is there. A link in its
 * place is refused, since it may lead to a secret of someone else's.
 */
export const hasDirectory = Effect.fn("hasDirectory")(function* <E>(
  directory: string,
  unreadable: (cause: unknown) => E
) {
  const fs = yield* FileSystem.FileSystem
  const folder = yield* fs
    .lstat(directory)
    .pipe(
      Effect.catchTag("PlatformError", (cause) =>
        cause.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(unreadable(cause))
      )
    )
  if (folder === undefined) return false
  if (folder.type !== "Directory") return yield* new DataDirectoryNotOurs({ path: directory })
  return true
})

/**
 * Reads the file at a path, if it is the kind of file that a secret is kept
 * in: a file itself, not a link to one, which is what both who writes it and
 * who reads it take. It says whether other users could read it, and gives its
 * text unless it is longer than `mostBytes`. None when there is no file.
 *
 * The file is looked at once more when it is open, without following a link,
 * so that what is read is what was checked.
 */
export const readSecretFile = Effect.fn("readSecretFile")(function* <E>(
  path: string,
  mostBytes: number,
  unreadable: (cause?: unknown) => E
) {
  const fs = yield* FileSystem.FileSystem
  // Before it is opened: opening a pipe would wait for its other end.
  const found = yield* fs
    .lstat(path)
    .pipe(
      Effect.catchTag("PlatformError", (cause) =>
        cause.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(unreadable(cause))
      )
    )
  if (found === undefined) return undefined
  if (found.type !== "File") return yield* Effect.fail(unreadable())
  const read = Effect.gen(function* () {
    const file = yield* fs.open(path, { flag: "r", noFollow: platform !== "win32" })
    const opened = yield* file.stat
    if (opened.type !== "File") return undefined
    // One byte more than it may hold, to see that it ends where it should,
    // also when it has grown since its size was taken.
    const bytes = Option.getOrElse(yield* file.readAlloc(mostBytes + 1), () => new Uint8Array())
    const whole = Number(opened.size) <= mostBytes && bytes.length <= mostBytes
    return {
      exposed: !isPrivate(opened.mode),
      text: whole ? new TextDecoder().decode(bytes) : undefined
    }
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", (cause) => Effect.fail(unreadable(cause)))
  )
  return (yield* read) ?? (yield* Effect.fail(unreadable()))
})
