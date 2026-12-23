import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { MachineId } from "@kunkodo/protocol"
import { Effect, FileSystem, Redacted } from "effect"
import { join } from "node:path"
import {
  machineCredentialPath,
  readMachineCredential,
  writeMachineCredential
} from "./MachineCredentialFile.ts"

const credential = {
  machineId: MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb267"),
  secret: "s".repeat(43)
}

const newDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return join(yield* fs.makeTempDirectoryScoped(), "data", "agent-manager")
})

/** What is wrong with the credential in the directory, which its message never quotes. */
const refusal = (directory: string) =>
  readMachineCredential(directory).pipe(
    Effect.flip,
    Effect.map((error) => {
      assert.notInclude(error.message, credential.secret)
      return error._tag === "MachineCredentialError" ? error.problem : error._tag
    })
  )

describe("the machine's credential file", () => {
  it.effect("is read as it was written, by the engineer's own user alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* newDirectory
      assert.isUndefined(yield* readMachineCredential(directory))
      yield* writeMachineCredential(directory, credential)
      const read = yield* readMachineCredential(directory)
      assert.strictEqual(read?.machineId, credential.machineId)
      assert.strictEqual(Redacted.value(read!.secret), credential.secret)
      const path = machineCredentialPath(directory)
      assert.strictEqual((yield* fs.stat(path)).mode & 0o777, 0o600)
      assert.strictEqual((yield* fs.stat(directory)).mode & 0o777, 0o700)
      yield* fs.remove(path)
      assert.isUndefined(yield* readMachineCredential(directory))
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect(
    "is refused when others can read it, behind a link, or when it holds anything else",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* newDirectory
        yield* writeMachineCredential(directory, credential)
        const path = machineCredentialPath(directory)
        yield* fs.chmod(path, 0o640)
        assert.strictEqual(yield* refusal(directory), "exposed")
        yield* fs.chmod(path, 0o600)
        for (const text of [
          "",
          credential.secret,
          JSON.stringify({ secret: credential.secret }),
          JSON.stringify({ ...credential, secret: `${credential.secret}s` }),
          JSON.stringify(credential) + " ".repeat(2048)
        ]) {
          yield* fs.writeFileString(path, text)
          assert.strictEqual(yield* refusal(directory), "malformed", text.trim())
        }

        const elsewhere = `${directory}-elsewhere`
        yield* writeMachineCredential(elsewhere, credential)
        yield* fs.remove(path)
        yield* fs.symlink(machineCredentialPath(elsewhere), path)
        assert.strictEqual(yield* refusal(directory), "unreadable")
        yield* fs.remove(directory, { recursive: true })
        yield* fs.symlink(elsewhere, directory)
        assert.strictEqual(yield* refusal(directory), "DataDirectoryNotOurs")
      }).pipe(Effect.provide(NodeServices.layer))
  )
})
