import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Logger, Redacted, type Scope } from "effect"
import { SecureRandom } from "effect/crypto"
import { join } from "node:path"
import { platform } from "node:process"
import {
  clientTokenPath,
  ensureClientToken,
  ensurePrivateDirectory,
  ensurePrivateDirectorySync,
  openPrivateAppend,
  readClientToken
} from "./ClientTokenFile.ts"
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync
} from "node:fs"
import { tmpdir } from "node:os"
import { execFileSync, spawnSync } from "node:child_process"

// A SecureRandom that counts up from zero, so its tokens are the same on every run.
const seeded = () => {
  let next = 0
  return Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => Uint8Array.from({ length: size }, () => next++ % 256))
  )
}
const token = (first: number) =>
  Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => first + index)).toString("base64url")
const [firstToken, secondToken] = [token(0), token(32)]

/** A data directory that does not exist yet, removed when the test ends. */
const newDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return join(yield* fs.makeTempDirectoryScoped(), "data", "agent-manager")
})

const modeOf = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.stat(path)).mode & 0o777
})

/** Runs an effect, and returns what it logged beside what it did. */
const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const lines: Array<string> = []
  const logger = Logger.make(({ message }) => void lines.push(String(message)))
  return effect.pipe(
    Effect.provide(Logger.layer([logger])),
    Effect.map((result) => ({ result, lines }))
  )
}

/** What is wrong with the token for a client, or with its directory. */
const refusal = (directory: string) =>
  readClientToken(directory).pipe(
    Effect.flip,
    Effect.map((error) => (error._tag === "ClientTokenError" ? error.problem : error._tag))
  )

/** The error of a client about the token's file, which is what a test expects. */
const tokenError = (directory: string) =>
  readClientToken(directory).pipe(
    Effect.flip,
    Effect.flatMap((error) =>
      error._tag === "ClientTokenError" ? Effect.succeed(error) : Effect.die(error)
    )
  )

const test = <E>(
  name: string,
  body: Effect.Effect<void, E, FileSystem.FileSystem | SecureRandom.SecureRandom | Scope.Scope>
) =>
  it.effect(name, () =>
    body.pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, seeded())))
  )

// Windows has no file modes to check (see `isPrivate`).
describe.skipIf(platform === "win32")("the client token file", () => {
  test(
    "is made on the first start, for the user alone, in a directory for the user alone",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const { result, lines } = yield* logged(ensureClientToken(directory))
      // 32 bytes from the secure source, as a subprotocol's name can carry them.
      assert.strictEqual(Redacted.value(result), firstToken)
      assert.match(firstToken, /^[A-Za-z0-9_-]{43}$/)
      const path = clientTokenPath(directory)
      assert.strictEqual(yield* fs.readFileString(path), `${firstToken}\n`)
      assert.strictEqual(yield* modeOf(path), 0o600)
      assert.strictEqual(yield* modeOf(directory), 0o700)
      assert.strictEqual(yield* modeOf(join(directory, "..")), 0o700)
      assert.deepStrictEqual(yield* fs.readDirectory(directory), ["client-token"])
      assert.deepStrictEqual(lines, [])
    })
  )

  test(
    "is the same token on every later start, and for a client that reads it",
    Effect.gen(function* () {
      const directory = yield* newDirectory
      yield* ensureClientToken(directory)
      const { result, lines } = yield* logged(ensureClientToken(directory))
      assert.strictEqual(Redacted.value(result), firstToken)
      assert.strictEqual(Redacted.value(yield* readClientToken(directory)), firstToken)
      assert.deepStrictEqual(lines, [])
    })
  )

  test(
    "does not show the token when it is printed",
    Effect.gen(function* () {
      const made = yield* ensureClientToken(yield* newDirectory)
      assert.notInclude(`${String(made)} ${JSON.stringify(made)}`, firstToken)
    })
  )

  test(
    "is replaced when other users could read it, without a word of the old one",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* ensureClientToken(directory)
      for (const mode of [0o644, 0o640, 0o604, 0o660]) {
        const before = (yield* fs.readFileString(path)).trim()
        yield* fs.chmod(path, mode)
        const { result, lines } = yield* logged(ensureClientToken(directory))
        assert.notStrictEqual(Redacted.value(result), before)
        assert.strictEqual(yield* fs.readFileString(path), `${Redacted.value(result)}\n`)
        assert.strictEqual(yield* modeOf(path), 0o600)
        assert.strictEqual(lines.length, 1)
        assert.include(lines[0], path)
        assert.notInclude(lines[0], before)
        assert.notInclude(lines[0], Redacted.value(result))
      }
    })
  )

  test(
    "is replaced when the file holds no token, without a word of what it held",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* ensureClientToken(directory)
      for (const content of [
        "",
        "\n",
        "not-a-token",
        firstToken.slice(1),
        `${firstToken}x`,
        `${firstToken.slice(1)}!`,
        `${firstToken}\n${firstToken}\n`,
        `${firstToken.slice(0, 20)} ${firstToken.slice(21)}`
      ]) {
        yield* fs.writeFileString(path, content)
        const { result, lines } = yield* logged(ensureClientToken(directory))
        const made = Redacted.value(result)
        assert.match(made, /^[A-Za-z0-9_-]{43}$/)
        assert.strictEqual(yield* fs.readFileString(path), `${made}\n`)
        assert.strictEqual(yield* modeOf(path), 0o600)
        assert.strictEqual(lines.length, 1)
        if (content.trim() !== "") assert.notInclude(lines[0], content.trim())
        assert.notInclude(lines[0], made)
      }
    })
  )

  test(
    "takes a token with or without the end of its line, and with nothing else around it",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* ensureClientToken(directory)
      const written = token(100)
      for (const content of [written, `${written}\n`]) {
        yield* fs.writeFileString(path, content)
        assert.strictEqual(Redacted.value(yield* ensureClientToken(directory)), written)
        assert.strictEqual(Redacted.value(yield* readClientToken(directory)), written)
      }
      // A token, and then something: that is not what the Agent Manager wrote.
      for (const content of [
        ` ${written}`,
        `${written} `,
        `${written}\r\n`,
        `${written}\n\n`,
        `\n${written}\n`,
        `${written}\n${written}`,
        `${written}\nand more`,
        `${written}\n${" ".repeat(200)}and more, far behind it`,
        `${written}\n${"\n".repeat(300)}`
      ]) {
        yield* fs.writeFileString(path, content)
        assert.strictEqual(yield* refusal(directory), "malformed", JSON.stringify(content))
        const { result, lines } = yield* logged(ensureClientToken(directory))
        assert.notStrictEqual(Redacted.value(result), written)
        assert.strictEqual(lines.length, 1)
        assert.notInclude(lines[0], written)
        assert.strictEqual(yield* fs.readFileString(path), `${Redacted.value(result)}\n`)
      }
    })
  )

  test(
    "closes a directory that other users could look into, and keeps the token in it",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      yield* ensureClientToken(directory)
      yield* fs.chmod(directory, 0o755)
      const { result, lines } = yield* logged(ensureClientToken(directory))
      assert.strictEqual(yield* modeOf(directory), 0o700)
      assert.strictEqual(Redacted.value(result), firstToken)
      assert.strictEqual(lines.length, 1)
      assert.include(lines[0], directory)
    })
  )

  test(
    "makes a private directory by itself, and leaves one that is private alone",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      assert.deepStrictEqual((yield* logged(ensurePrivateDirectory(directory))).lines, [])
      assert.strictEqual(yield* modeOf(directory), 0o700)
      // Stricter than it has to be: not widened.
      yield* fs.chmod(directory, 0o500)
      assert.deepStrictEqual((yield* logged(ensurePrivateDirectory(directory))).lines, [])
      assert.strictEqual(yield* modeOf(directory), 0o500)
      yield* fs.chmod(directory, 0o700)
    })
  )

  test(
    "is not written through what an earlier start left half-made",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* fs.makeDirectory(directory, { recursive: true })
      // Open to all, as another user's file would have to be.
      yield* fs.writeFileString(`${path}.new`, "left behind")
      yield* fs.chmod(`${path}.new`, 0o666)
      assert.strictEqual(Redacted.value(yield* ensureClientToken(directory)), firstToken)
      assert.strictEqual(yield* modeOf(path), 0o600)
      assert.deepStrictEqual(yield* fs.readDirectory(directory), ["client-token"])
    })
  )

  test(
    "fails the start, and changes nothing, where the token is not a file",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* fs.makeDirectory(path, { recursive: true })
      const folder = yield* ensureClientToken(directory).pipe(Effect.flip)
      assert.strictEqual(folder._tag, "ClientTokenError")
      assert.strictEqual(folder.problem, "unreadable")
      assert.strictEqual(folder.path, path)
      assert.strictEqual((yield* fs.stat(path)).type, "Directory")
      assert.strictEqual(yield* refusal(directory), "unreadable")

      // A link, even to a well-formed token of the user's own.
      yield* fs.remove(path, { recursive: true })
      const elsewhere = join(directory, "elsewhere")
      yield* fs.writeFileString(elsewhere, `${secondToken}\n`, { mode: 0o600 })
      yield* fs.symlink(elsewhere, path)
      const link = yield* ensureClientToken(directory).pipe(Effect.flip)
      assert.strictEqual(link.problem, "unreadable")
      assert.notInclude(link.message, secondToken)
      assert.strictEqual(yield* refusal(directory), "unreadable")
      assert.strictEqual(yield* fs.readLink(path), elsewhere)
      assert.strictEqual(yield* fs.readFileString(elsewhere), `${secondToken}\n`)
    })
  )

  test(
    "is not given to a client from a file that other users could read",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* ensureClientToken(directory)
      for (const mode of [0o644, 0o640, 0o604]) {
        yield* fs.chmod(path, mode)
        const error = yield* tokenError(directory)
        assert.strictEqual(error.problem, "exposed")
        assert.notInclude(`${error.message} ${JSON.stringify(error)}`, firstToken)
      }
      // A client changes nothing: the Agent Manager replaces it at its next start.
      assert.strictEqual(yield* fs.readFileString(path), `${firstToken}\n`)
      assert.strictEqual(yield* modeOf(path), 0o604)
    })
  )

  test(
    "takes no file that is too large to be a token",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const path = clientTokenPath(directory)
      yield* ensureClientToken(directory)
      const written = token(100)
      yield* fs.writeFileString(path, `${" ".repeat(300)}${written}`)
      assert.strictEqual(yield* refusal(directory), "malformed")
      const { result, lines } = yield* logged(ensureClientToken(directory))
      assert.notStrictEqual(Redacted.value(result), written)
      assert.strictEqual(lines.length, 1)
    })
  )

  test(
    "refuses a link in place of the data directory, and leaves its target as it was",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      // A directory of someone else's, which others may look into, with a
      // token in it that would do in every other way.
      const target = join(directory, "..", "someone-elses")
      const theirs = token(100)
      yield* fs.makeDirectory(target, { recursive: true })
      yield* fs.chmod(target, 0o755)
      yield* fs.writeFileString(clientTokenPath(target), `${theirs}\n`, { mode: 0o600 })
      assert.strictEqual(Redacted.value(yield* readClientToken(target)), theirs)
      yield* fs.symlink(target, directory)

      const refused = yield* ensurePrivateDirectory(directory).pipe(Effect.flip)
      assert.strictEqual(refused._tag, "DataDirectoryNotOurs")
      assert.include(refused.message, directory)
      const start = yield* ensureClientToken(directory).pipe(Effect.flip)
      assert.strictEqual(start.problem, "unwritable")
      // A client takes no token through the link either.
      const client = yield* readClientToken(directory).pipe(Effect.flip)
      assert.strictEqual(client._tag, "DataDirectoryNotOurs")
      assert.notInclude(`${client.message} ${JSON.stringify(client)}`, theirs)

      assert.strictEqual(yield* modeOf(target), 0o755)
      assert.deepStrictEqual(yield* fs.readDirectory(target), ["client-token"])
      assert.strictEqual(yield* fs.readFileString(clientTokenPath(target)), `${theirs}\n`)
      assert.strictEqual(yield* fs.readLink(directory), target)

      // A link to nothing is no place to make the directory either.
      yield* fs.remove(directory)
      yield* fs.symlink(join(directory, "..", "nowhere"), directory)
      const dangling = yield* ensurePrivateDirectory(directory).pipe(Effect.flip)
      assert.strictEqual(dangling._tag, "DataDirectoryNotOurs")
      assert.strictEqual(yield* fs.exists(join(directory, "..", "nowhere")), false)
      assert.strictEqual(yield* refusal(directory), "DataDirectoryNotOurs")
    })
  )

  // Root reads every file, whatever its mode.
  it.effect.skipIf(process.getuid?.() === 0)(
    "fails the start where the user cannot read their own file",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* newDirectory
        const path = clientTokenPath(directory)
        yield* ensureClientToken(directory)
        yield* fs.chmod(path, 0o000)
        for (const take of [
          ensureClientToken(directory).pipe(Effect.flip),
          tokenError(directory)
        ]) {
          const error = yield* take
          assert.strictEqual(error.problem, "unreadable")
          assert.include(error.message, path)
        }
        // Also where others could read it: it is not replaced unread.
        yield* fs.chmod(path, 0o044)
        const exposed = yield* ensureClientToken(directory).pipe(Effect.flip)
        assert.strictEqual(exposed.problem, "unreadable")
        assert.strictEqual(yield* modeOf(path), 0o044)

        yield* fs.chmod(path, 0o600)
        assert.strictEqual(Redacted.value(yield* readClientToken(directory)), firstToken)
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, seeded())))
  )

  test(
    "fails the start where the directory cannot be made",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      yield* fs.makeDirectory(join(directory, ".."), { recursive: true })
      yield* fs.writeFileString(directory, "a file where the directory belongs")
      const error = yield* ensureClientToken(directory).pipe(Effect.flip)
      assert.strictEqual(error.problem, "unwritable")
    })
  )

  test(
    "tells a client that there is no token yet, or none that it can use",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      const missing = yield* tokenError(directory)
      assert.strictEqual(missing.problem, "missing")
      assert.include(missing.message, clientTokenPath(directory))

      yield* fs.makeDirectory(directory, { recursive: true })
      yield* fs.writeFileString(clientTokenPath(directory), "SECRET but not a token", {
        mode: 0o600
      })
      const malformed = yield* tokenError(directory)
      assert.strictEqual(malformed.problem, "malformed")
      assert.notInclude(`${malformed.message} ${JSON.stringify(malformed)}`, "SECRET")
      // A client changes nothing: only the Agent Manager writes the file.
      assert.strictEqual(
        yield* fs.readFileString(clientTokenPath(directory)),
        "SECRET but not a token"
      )
    })
  )
})

const hasMkfifo = platform !== "win32" && spawnSync("mkfifo", ["--help"]).error === undefined

const inFolder = (use: (folder: string) => void) => () => {
  const folder = mkdtempSync(join(tmpdir(), "kunkodo-private-"))
  try {
    use(folder)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe.skipIf(platform === "win32")("private directories and files, at once", () => {
  it(
    "makes a private directory, closes an open one, and refuses a link",
    inFolder((folder) => {
      const made = join(folder, "a", "desktop")
      ensurePrivateDirectorySync(made)
      assert.strictEqual(statSync(made).mode & 0o777, 0o700)

      const open = join(folder, "open")
      mkdirSync(open, { mode: 0o755 })
      chmodSync(open, 0o755)
      ensurePrivateDirectorySync(open)
      assert.strictEqual(statSync(open).mode & 0o777, 0o700)

      const link = join(folder, "link")
      symlinkSync(open, link)
      assert.throws(() => ensurePrivateDirectorySync(link), /is a link, or not a directory/)
      writeFileSync(join(folder, "file"), "")
      assert.throws(() => ensurePrivateDirectorySync(join(folder, "file")), /not a directory/)
    })
  )

  it(
    "appends to a file that only its owner can read, never through a link",
    inFolder((folder) => {
      const log = join(folder, "agent-manager.log")
      const first = openPrivateAppend(log)
      writeSync(first, "one\n")
      closeSync(first)
      assert.strictEqual(statSync(log).mode & 0o777, 0o600)

      chmodSync(log, 0o644)
      const second = openPrivateAppend(log)
      writeSync(second, "two\n")
      closeSync(second)
      assert.strictEqual(statSync(log).mode & 0o777, 0o600)
      assert.strictEqual(readFileSync(log, "utf8"), "one\ntwo\n")

      const elsewhere = join(folder, "elsewhere")
      writeFileSync(elsewhere, "")
      symlinkSync(elsewhere, join(folder, "linked.log"))
      assert.throws(() => openPrivateAppend(join(folder, "linked.log")), /is a link, or not a file/)
      assert.strictEqual(readFileSync(elsewhere, "utf8"), "")
    })
  )

  it.skipIf(!hasMkfifo)(
    "refuses a pipe at once, without waiting for a reader",
    inFolder((folder) => {
      const pipe = join(folder, "agent-manager.log")
      execFileSync("mkfifo", [pipe])
      assert.throws(() => openPrivateAppend(pipe), /is a link, or not a file/)
    })
  )
})
