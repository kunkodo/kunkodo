import { NodeFileSystem } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { CoordinatorClient } from "@kunkodo/client"
import type { MachineCredential } from "@kunkodo/protocol"
import { Effect, FileSystem, Redacted, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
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
import { buildImage, readContext, runInImage } from "./support/Image.ts"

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
      // All of the container's own addresses. Here there is no container to
      // keep them in, so it listens on this machine's loopback alone.
      assert.strictEqual(environment["KUNKODO_COORDINATOR_LISTEN_HOST"], "0.0.0.0")
      environment["KUNKODO_COORDINATOR_LISTEN_HOST"] = "127.0.0.1"
      const server = yield* startProgram({
        command: image.command,
        cwd: join(image.root, image.workdir),
        dataRoot: join(image.root, environment["KUNKODO_DATA_DIR"] ?? ""),
        // Nothing of this process's but where Node is.
        environment: { PATH: process.env["PATH"], ...environment }
      })
      assert.include(server.log(), `Listening on http://127.0.0.1:${server.port}`)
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

it.effect("keeps what a checkout may hold of secrets out of the image's build", () =>
  Effect.gen(function* () {
    const inContext = yield* readContext
    for (const folder of ["", "apps/workstream-coordinator/", "packages/protocol/src/"]) {
      for (const name of [
        "kunkodo.dump",
        ".env",
        ".env.local",
        "admin-code",
        "client-token",
        "forge-tokens.json",
        "machine-credential.json",
        "coordinator.sqlite"
      ]) {
        assert.isFalse(inContext(folder + name), folder + name)
      }
    }
    assert.isTrue(inContext("apps/workstream-coordinator/src/main.ts"))
  })
)

const readme = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(join(import.meta.dirname, "../README.md"))
}).pipe(Effect.provide(NodeFileSystem.layer))

// README.md's own commands, with a `docker` that only writes down what it is
// asked, and fails when it is asked for `failing`.
const restoreWith = Effect.fn("restoreWith")(function* (failing: string) {
  const [, commands = ""] = /To restore one[^]*?```sh\n([^]*?)```/.exec(yield* readme) ?? []
  const [, dump = ""] = /dump=~\/(\S+)/.exec(commands) ?? []
  const fs = yield* FileSystem.FileSystem
  const home = yield* tempRoot
  const log = join(home, "log")
  yield* fs.makeDirectory(join(home, dump, ".."), { recursive: true })
  yield* fs.writeFileString(join(home, dump), "")
  yield* fs.writeFileString(
    join(home, "docker"),
    `#!/bin/sh\necho "$*" >> "$HOME/log"\ncase "$*" in *"$FAILING"*) exit 1 ;; esac\n`,
    { mode: 0o755 }
  )
  assert.notStrictEqual(home, homedir())
  const { status } = spawnSync("sh", ["-c", commands], {
    env: { HOME: home, FAILING: failing, PATH: `${home}${delimiter}${process.env["PATH"]}` }
  })
  return { status, asked: (yield* fs.readFileString(log)).trim().split("\n") }
}, Effect.provide(NodeFileSystem.layer))

it.live("restores a backup beside the database, and goes no further than what fails", () =>
  Effect.gen(function* () {
    const whole = yield* restoreWith("nothing of it")
    assert.strictEqual(whole.status, 0)
    // The whole project: a new one has no Tailscale running yet.
    assert.strictEqual(whole.asked.at(-1), "compose up --detach")
    const dropped = whole.asked.findIndex((command) => / dropdb .* kunkodo$/.test(command))
    for (const step of ["createdb", "pg_restore", "UPDATE change_log"]) {
      const at = whole.asked.findIndex((command) => command.includes(step))
      assert.isTrue(at >= 0 && at < dropped, step)
      const { status, asked } = yield* restoreWith(step)
      assert.notStrictEqual(status, 0, step)
      assert.deepStrictEqual(asked, whole.asked.slice(0, at + 1), step)
    }
    for (const step of ["ALTER DATABASE", "stop coordinator"]) {
      const { status, asked } = yield* restoreWith(step)
      assert.notStrictEqual(status, 0, step)
      assert.notInclude(asked, "compose up --detach", step)
    }
  })
)

const Version = Schema.Struct({ version: Schema.Int })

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

    const [, statement = ""] = /"(UPDATE change_log [^"]+)"/.exec(yield* readme) ?? []
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const { version } = yield* SqlSchema.findOne({
        Request: Schema.Void,
        Result: Version,
        execute: () => sql`SELECT current_setting('server_version_num')::int AS version`
      })(undefined)
      if (version < 180000) context.skip("uuidv7() is Postgres 18's")
      yield* sql.unsafe(statement)
    }).pipe(Effect.provide(layerPostgres(url)))

    const second = yield* start(root, "", environment)
    const after = yield* health.pipe(Effect.provide(connect(second, admin)), Effect.scoped)
    assert.isDefined(after.changeLogId)
    assert.notStrictEqual(after.changeLogId, before.changeLogId)
  })
)
