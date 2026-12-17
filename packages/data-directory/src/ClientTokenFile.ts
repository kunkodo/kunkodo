import { Effect, FileSystem, Option, Redacted, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync
} from "node:fs"
import { join } from "node:path"
import { platform } from "node:process"

/**
 * The file in which the Agent Manager keeps its client token (client decision
 * 0004): a secret that every client has to prove it has, to connect. It is
 * here, and not in the Agent Manager, because the programs that read it, such
 * as the desktop app, have to agree with it on where the file is and what is
 * in it.
 *
 * Only the engineer's own user can read the file. Programs that they run read
 * it; other users of the machine cannot, and so cannot connect.
 *
 * That rests on the modes of the file and of its directory, and on nothing
 * that modes do not show (see `isPrivate`): the default data directory is
 * taken to have no access control list that lets others in, and one that the
 * engineer chose with `KUNKODO_DATA_DIR` is theirs to check.
 */

/** In a service's data directory: `<root>/agent-manager/client-token`. */
export const clientTokenPath = (directory: string): string => join(directory, "client-token")

/** A token is 32 random bytes, written as 43 characters of base64url. */
const tokenBytes = 32
const tokenLength = 43
/** All that the file holds: the token, and at most the end of its line. */
const fileLength = tokenLength + 1
const wellFormed = /^[A-Za-z0-9_-]{43}\n?$/

/** For the owner alone: nothing for the group or for others. */
const ownerOnly = 0o077
const privateFile = 0o600
const privateDirectory = 0o700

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
const isPrivate = (mode: number) => platform === "win32" || (mode & ownerOnly) === 0

export class ClientTokenError extends Schema.TaggedError<
  ClientTokenError,
  { readonly brand: unique symbol }
>()("ClientTokenError", {
  path: Schema.String,
  problem: Schema.Literals(["missing", "malformed", "exposed", "unreadable", "unwritable"]),
  cause: Schema.optional(Schema.Defect())
}) {
  // Never what the file holds: it may be a token, or most of one.
  override get message() {
    switch (this.problem) {
      case "missing":
        return `There is no client token at ${this.path}. The Agent Manager writes it when it starts.`
      case "malformed":
        return `The file at ${this.path} does not hold a client token. Restart the Agent Manager to get a new one.`
      case "exposed":
        return `Other users of this machine can read the client token at ${this.path}. Restart the Agent Manager to get a new one.`
      case "unreadable":
        return `The client token at ${this.path} cannot be read. Check that it is a file of your own and not a link, or delete it and restart the Agent Manager to get a new one.`
      case "unwritable":
        return `The client token cannot be written to ${this.path}. Check that its folder is your own.`
    }
  }
}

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
 * Makes a data directory that only the engineer's own user can enter, or
 * closes one that others could. What is in it, the token and the database, is
 * then out of their reach whatever its own mode is.
 *
 * A link in its place is refused, before anything is changed: its target may
 * be anyone's, and would be closed to its other users and filled with our
 * files. The directories above it may be links, as `/tmp` is on macOS.
 */
export const ensurePrivateDirectory = Effect.fn("ensurePrivateDirectory")(function* (
  directory: string
) {
  const fs = yield* FileSystem.FileSystem
  const look = fs.lstat(directory)
  const found = yield* look.pipe(
    Effect.catchTag("PlatformError", (cause) =>
      cause.reason._tag === "NotFound"
        ? // The mode is for the directories that this makes.
          fs
            .makeDirectory(directory, { recursive: true, mode: privateDirectory })
            .pipe(Effect.andThen(look))
        : Effect.fail(cause)
    )
  )
  if (found.type !== "Directory") return yield* new DataDirectoryNotOurs({ path: directory })
  if (isPrivate(found.mode)) return
  yield* fs.chmod(directory, privateDirectory)
  yield* Effect.logWarning(
    `Other users of this machine could look into ${directory}. It is closed to them now.`
  )
})

/**
 * `ensurePrivateDirectory` for a process that cannot wait, such as Electron's
 * main process before it is ready: the same checks, done at once. It throws
 * `DataDirectoryNotOurs` for a link or a file in the directory's place, and
 * Node's own error when the directory can be neither made nor closed.
 */
export const ensurePrivateDirectorySync = (directory: string): void => {
  let found: ReturnType<typeof lstatSync> | undefined
  try {
    found = lstatSync(directory)
  } catch (cause) {
    if ((cause as { code?: unknown }).code !== "ENOENT") throw cause
    mkdirSync(directory, { recursive: true, mode: privateDirectory })
    found = lstatSync(directory)
  }
  if (!found.isDirectory()) throw new DataDirectoryNotOurs({ path: directory })
  if (!isPrivate(found.mode)) chmodSync(directory, privateDirectory)
}

/** What is to be a private file of ours is a link, or not a file. */
export class PrivateFileNotOurs extends Schema.TaggedError<
  PrivateFileNotOurs,
  { readonly brand: unique symbol }
>()("PrivateFileNotOurs", { path: Schema.String }) {
  override get message() {
    return `${this.path} is a link, or not a file. Kunkodo writes to no link: delete it.`
  }
}

/**
 * Opens a file to append to, as only the engineer may read it: made with mode
 * 0600, never through a link, and closed to others if it was not. For a log,
 * which can say what the agents did. It throws `PrivateFileNotOurs` for a link
 * or what is not a file, and Node's own error otherwise. The caller closes
 * the descriptor.
 *
 * It opens without waiting (O_NONBLOCK): a pipe with no reader would
 * otherwise hold the thread until one came. On a file the flag changes
 * nothing.
 */
export const openPrivateAppend = (path: string): number => {
  const flags = platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
  let descriptor: number
  try {
    descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | flags,
      privateFile
    )
  } catch (cause) {
    // A link at the path, what O_NOFOLLOW refuses, or a pipe without a
    // reader, which O_NONBLOCK does not wait for.
    const code = (cause as { code?: unknown }).code
    if (code === "ELOOP" || code === "ENXIO") throw new PrivateFileNotOurs({ path })
    throw cause
  }
  try {
    const opened = fstatSync(descriptor)
    if (!opened.isFile()) throw new PrivateFileNotOurs({ path })
    if (!isPrivate(opened.mode)) fchmodSync(descriptor, privateFile)
    return descriptor
  } catch (cause) {
    closeSync(descriptor)
    throw cause
  }
}

/**
 * Reads the file at a path, if it is the kind of file that a token is kept
 * in: a file itself, not a link to one, which is what both the Agent Manager
 * and a client take. It says whether other users could read it, and gives the
 * token only if the file holds one.
 *
 * The file is looked at once more when it is open, without following a link,
 * so that what is read is what was checked. It holds a token only if it holds
 * nothing else: no space around it, and nothing after the end of its line.
 */
const readTokenFile = Effect.fn("readTokenFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const unreadable = (cause?: unknown) =>
    new ClientTokenError({ path, problem: "unreadable", cause })
  // Before it is opened: opening a pipe would wait for its other end.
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
    // One byte more than it may hold, to see that it ends where it should,
    // also when it has grown since its size was taken.
    const bytes = Option.getOrElse(yield* file.readAlloc(fileLength + 1), () => new Uint8Array())
    const text = new TextDecoder().decode(bytes)
    const holdsToken = Number(opened.size) <= fileLength && wellFormed.test(text)
    return {
      exposed: !isPrivate(opened.mode),
      token: holdsToken ? Redacted.make(text.slice(0, tokenLength)) : undefined
    }
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", (cause) => Effect.fail(unreadable(cause)))
  )
})

/**
 * The token in a data directory, as a client reads it. It fails when there is
 * none, as before the Agent Manager's first start, and when the file is not
 * one that the Agent Manager would take: a link, in place of the file or of
 * its directory, or a file that is open to other users.
 *
 * The token changes only when the Agent Manager starts, so a client whose
 * connection is refused reads it again.
 */
export const readClientToken = Effect.fn("readClientToken")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = clientTokenPath(directory)
  // As the Agent Manager does: a link may lead to a token of someone else's.
  const folder = yield* fs
    .lstat(directory)
    .pipe(
      Effect.catchTag("PlatformError", (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.fail(new ClientTokenError({ path, problem: "unreadable", cause }))
      )
    )
  if (folder === undefined) return yield* new ClientTokenError({ path, problem: "missing" })
  if (folder.type !== "Directory") return yield* new DataDirectoryNotOurs({ path: directory })
  const file = yield* readTokenFile(path)
  if (file === undefined) return yield* new ClientTokenError({ path, problem: "missing" })
  if (file.exposed) return yield* new ClientTokenError({ path, problem: "exposed" })
  if (file.token === undefined) return yield* new ClientTokenError({ path, problem: "malformed" })
  return file.token
})

/**
 * The token in a data directory, as the Agent Manager takes it when it starts:
 * the one that is there, or a new one.
 *
 * A new one is made when there is none, when the file does not hold one, and
 * when other users could read the file: they may know that token. Deleting
 * the file is how the engineer gets a new one. A file that cannot be read at
 * all is left alone, and fails the start, and so does a link.
 *
 * Call it from one process at a time for a directory: a second one could
 * replace the token that the first has just taken. The Agent Manager calls it
 * once it holds the lock on its database.
 */
export const ensureClientToken = Effect.fn("ensureClientToken")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const random = yield* SecureRandom.SecureRandom
  const path = clientTokenPath(directory)
  const unwritable = (cause: unknown) =>
    new ClientTokenError({ path, problem: "unwritable", cause })

  yield* ensurePrivateDirectory(directory).pipe(Effect.mapError(unwritable))

  const file = yield* readTokenFile(path)
  if (file?.exposed === true) {
    yield* Effect.logWarning(
      `Other users of this machine could read the client token in ${path}. It is replaced by a new one, which clients have to read again.`
    )
  } else if (file !== undefined) {
    if (file.token !== undefined) return file.token
    yield* Effect.logWarning(
      `The file ${path} did not hold a client token. It is replaced by a new one, which clients have to read again.`
    )
  }

  const token = Buffer.from(yield* random.randomBytes(tokenBytes)).toString("base64url")
  // Written beside it and moved into place, so that a client reads either the
  // old token or the whole new one. The file is private from its first byte.
  const draft = `${path}.new`
  yield* Effect.gen(function* () {
    yield* fs.remove(draft, { force: true })
    yield* fs.writeFileString(draft, `${token}\n`, { flag: "wx", mode: privateFile })
    yield* fs.rename(draft, path)
  }).pipe(Effect.mapError(unwritable))
  return Redacted.make(token)
})
