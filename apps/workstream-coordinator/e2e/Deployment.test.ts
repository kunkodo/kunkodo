import { NodeFileSystem } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { CoordinatorClient } from "@kunkodo/client"
import type { MachineCredential } from "@kunkodo/protocol"
import { Effect, FileSystem, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { join } from "node:path"
import packageJson from "../package.json" with { type: "json" }
import { layerPostgres } from "../src/Postgres.ts"
import { hasTestPostgres, makePostgresDatabase } from "../src/test/Dialects.ts"
import {
  type BuiltServer,
  CryptoLive,
  enrollAdmin,
  proofFor,
  requestTo,
  start,
  startProgram,
  tempRoot,
  urlOf
} from "./support/BuiltServer.ts"
import { buildImage, runInImage } from "./support/Image.ts"

const tokenOf = ({ machineId, secret }: MachineCredential) => ({
  machineId,
  secret: Redacted.make(secret)
})

const connect = (server: BuiltServer, admin: MachineCredential) =>
  CoordinatorClient.layer({ url: urlOf(server), token: tokenOf(admin) })

// What the Dockerfile says, followed without Docker, with the settings that the
// Compose example adds.
it.live.each(hasTestPostgres ? ["SQLite", "Postgres"] : ["SQLite"])(
  "runs as its image does, on %s, and enrols the first admin",
  (store) =>
    Effect.gen(function* () {
      const image = yield* buildImage(yield* tempRoot)
      const database = store === "Postgres" ? Redacted.value(yield* makePostgresDatabase) : ""
      const host = "kunkodo.example.ts.net"
      const environment: Record<string, string> = {
        ...image.environment,
        KUNKODO_COORDINATOR_DATABASE_URL: database,
        KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: host
      }
      assert.strictEqual(environment["KUNKODO_COORDINATOR_LISTEN_HOST"], "0.0.0.0")
      const server = yield* startProgram({
        command: image.command,
        cwd: join(image.root, image.workdir),
        dataRoot: join(image.root, environment["KUNKODO_DATA_DIR"] ?? ""),
        // Nothing of this process's but where Node is.
        environment: { PATH: process.env["PATH"], ...environment }
      })
      yield* runInImage(image.healthcheck, { KUNKODO_COORDINATOR_PORT: String(server.port) })

      const admin = yield* enrollAdmin(server)
      yield* Effect.gen(function* () {
        const client = yield* CoordinatorClient
        assert.strictEqual((yield* client.Health()).version, packageJson.version)
        const { members } = yield* client.ListMembers({})
        assert.deepStrictEqual(
          members.map(({ name, role }) => ({ name, role })),
          [{ name: "Ada", role: "admin" }]
        )
      }).pipe(Effect.provide(connect(server, admin)), Effect.scoped)

      const { machineId, secret } = tokenOf(admin)
      const proof = yield* proofFor(server, secret, "workstream-coordinator", machineId, host)
      assert.strictEqual((yield* requestTo(server, proof, { host })).status, 101)

      // It stops by itself, with Effect's code for it. Docker would kill it.
      yield* server.terminate
      assert.deepStrictEqual(yield* server.exited, { code: 130, signal: null })
      // Nothing listens now.
      const unhealthy = yield* runInImage(image.healthcheck, {
        KUNKODO_COORDINATOR_PORT: String(server.port)
      }).pipe(Effect.flip)
      assert.include(unhealthy.cause, { code: 1 })
    }).pipe(Effect.provide(CryptoLive))
)

// README.md's own statement, on a database as a backup leaves it.
it.live.skipIf(!hasTestPostgres)("takes a restored database for another change log", (context) =>
  Effect.gen(function* () {
    const url = yield* makePostgresDatabase
    const environment = { KUNKODO_COORDINATOR_DATABASE_URL: Redacted.value(url) }
    const root = yield* tempRoot
    const first = yield* start(root, "", environment)
    const admin = yield* enrollAdmin(first)
    const health = Effect.flatMap(CoordinatorClient, (client) => client.Health())
    const before = yield* health.pipe(Effect.provide(connect(first, admin)), Effect.scoped)
    yield* first.terminate
    yield* first.exited

    const fs = yield* FileSystem.FileSystem
    const readme = yield* fs.readFileString(join(import.meta.dirname, "../README.md"))
    const [, statement = ""] = /"(UPDATE change_log [^"]+)"/.exec(readme) ?? []
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [server] = yield* sql<{
        version: number
      }>`SELECT current_setting('server_version_num')::int AS version`
      if ((server?.version ?? 0) < 180000) context.skip("uuidv7() is Postgres 18's")
      yield* sql.unsafe(statement)
    }).pipe(Effect.provide(layerPostgres(url)))

    const second = yield* start(root, "", environment)
    const after = yield* health.pipe(Effect.provide(connect(second, admin)), Effect.scoped)
    assert.isDefined(after.changeLogId)
    assert.notStrictEqual(after.changeLogId, before.changeLogId)
  }).pipe(Effect.provide(NodeFileSystem.layer))
)
