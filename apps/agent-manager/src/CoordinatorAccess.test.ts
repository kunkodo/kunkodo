import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  clientTokenPath,
  ensurePrivateDirectory,
  machineCredentialPath,
  writeMachineCredential
} from "@kunkodo/data-directory"
import { MachineId } from "@kunkodo/protocol"
import { ConfigProvider, Effect, FileSystem, Redacted } from "effect"
import { join } from "node:path"
import { coordinatorAccess } from "./CoordinatorAccess.ts"

const token = "t".repeat(43)
const credential = {
  machineId: MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb267"),
  secret: "s".repeat(43)
}

/** A data root with a local Coordinator's token, and access as these settings have it. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const local = join(root, "workstream-coordinator")
  yield* ensurePrivateDirectory(local)
  yield* fs.writeFileString(clientTokenPath(local), token, { mode: 0o600 })
  const accessWith = (settings: Record<string, string> = {}) =>
    coordinatorAccess.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ KUNKODO_DATA_DIR: root, ...settings })
      )
    )
  const proved = (settings?: Record<string, string>) =>
    Effect.gen(function* () {
      const { address, secret } = yield* accessWith(settings)
      const read = yield* secret
      return Redacted.isRedacted(read)
        ? { address, token: Redacted.value(read) }
        : { address, machineId: read.machineId, secret: Redacted.value(read.secret) }
    })
  return { fs, accessWith, proved, directory: join(root, "agent-manager") }
})

it.effect(
  "proves the local token to this machine's own Coordinator, and its secret to a joined one",
  () =>
    Effect.gen(function* () {
      const { proved, directory } = yield* setup
      const team = {
        KUNKODO_COORDINATOR_URL: "wss://Team.example/",
        KUNKODO_COORDINATOR_PORT: "7431"
      }
      const loopback = { KUNKODO_COORDINATOR_URL: "http://127.0.0.1:7500" }
      assert.deepStrictEqual(yield* proved(), { address: "http://127.0.0.1:7430", token })
      assert.deepStrictEqual(yield* proved({ KUNKODO_COORDINATOR_PORT: "7431" }), {
        address: "http://127.0.0.1:7431",
        token
      })
      // Not enrolled: the token is for this machine alone, never offered elsewhere.
      assert.deepStrictEqual(yield* proved(loopback), { address: "http://127.0.0.1:7500", token })
      assert.strictEqual((yield* Effect.flip(proved(team)))._tag, "MachineNotEnrolled")

      yield* writeMachineCredential(directory, credential)
      assert.deepStrictEqual(yield* proved(team), {
        address: "https://team.example",
        ...credential
      })
      assert.deepStrictEqual(yield* proved(loopback), {
        address: "http://127.0.0.1:7500",
        ...credential
      })
      // Left behind by a machine that has gone back to its own.
      assert.deepStrictEqual(yield* proved(), { address: "http://127.0.0.1:7430", token })
    }).pipe(Effect.provide(NodeServices.layer))
)

it.effect(
  "reads the credential for each connection, and never the token in place of a bad one",
  () =>
    Effect.gen(function* () {
      const { fs, accessWith, directory } = yield* setup
      const { secret } = yield* accessWith({ KUNKODO_COORDINATOR_URL: "http://127.0.0.1:7500" })
      yield* writeMachineCredential(directory, credential)
      const renewed = { ...credential, secret: "r".repeat(43) }
      for (const { machineId, secret: written } of [credential, renewed]) {
        yield* writeMachineCredential(directory, { machineId, secret: written })
        const read = yield* secret
        assert(!Redacted.isRedacted(read))
        assert.strictEqual(Redacted.value(read.secret), written)
      }
      yield* fs.chmod(machineCredentialPath(directory), 0o644)
      assert.include(yield* Effect.flip(secret), {
        _tag: "MachineCredentialError",
        problem: "exposed"
      })
    }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("refuses a Coordinator elsewhere in the clear", () =>
  Effect.gen(function* () {
    const { accessWith } = yield* setup
    for (const url of ["http://team.example", "ws://10.0.0.2:7430"]) {
      const error = yield* Effect.flip(accessWith({ KUNKODO_COORDINATOR_URL: url }))
      assert.include(String(error), "Expected a Coordinator's address")
    }
  }).pipe(Effect.provide(NodeServices.layer))
)
