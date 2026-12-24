import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { writeMachineCredential } from "@kunkodo/data-directory"
import { MachineId } from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, FileSystem, Redacted } from "effect"
import { makeCoordinatorMove } from "./CoordinatorMove.ts"
import type { CoordinatorSettings } from "./CoordinatorSettings.ts"
import { DesktopConfig } from "./DesktopConfig.ts"
import type { Supervisor } from "./Supervisor.ts"

const config = Effect.provide(
  DesktopConfig,
  DesktopConfig.layer({ packaged: false, program: "test", bundledVersion: "1.0.0" })
)
const service: typeof Supervisor.Service = {
  start: Effect.void,
  stop: Effect.void,
  token: Effect.die("Unexpected token read"),
  status: { getSnapshot: () => ({ state: "stopped" }), subscribe: () => () => undefined }
}
const machineId = MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb201")
const team = { type: "team", url: "https://team.example", machineId } as const
const invite = { code: "abcdefghijklmnopqrstuv" }

it.effect("distinguishes the local address, an invalid address and an existing team", () =>
  Effect.gen(function* () {
    const desktop = yield* config
    let selection: CoordinatorSettings = { type: "local" }
    const move = yield* makeCoordinatorMove(
      desktop,
      service,
      service,
      () => selection,
      () => {}
    )
    for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
      const error = yield* move
        .join({ ...invite, url: `http://${host}:${desktop.coordinatorPort}` })
        .pipe(Effect.flip)
      assert.include(error, { reason: "own_address" })
    }
    const invalid = yield* move.join({ ...invite, url: "http://team.example" }).pipe(Effect.flip)
    assert.include(invalid, { reason: "invalid_address" })
    selection = team
    const joined = yield* move.join({ ...invite, url: "https://other.example" }).pipe(Effect.flip)
    assert.include(joined, { reason: "already_joined" })
  }).pipe(Effect.provide(NodeServices.layer))
)

it.live("answers token reads and manager control while an import source is starting", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const desktop = { ...(yield* config), serviceDir: yield* fs.makeTempDirectoryScoped() }
    const secret = "s".repeat(43)
    yield* writeMachineCredential(desktop.serviceDir, { machineId, secret })
    const starting = yield* Deferred.make<void>()
    let started = false
    const move = yield* makeCoordinatorMove(
      desktop,
      {
        ...service,
        start: Effect.sync(() => {
          started = true
        })
      },
      { ...service, start: Effect.andThen(Deferred.succeed(starting, undefined), Effect.never) },
      () => team,
      () => {}
    )
    const listing = yield* Effect.forkChild(move.list)
    yield* Deferred.await(starting)
    assert.strictEqual(yield* move.token(team.url).pipe(Effect.timeout("2 seconds")), secret)
    yield* move.startManager.pipe(Effect.timeout("2 seconds"))
    assert.isTrue(started)
    yield* Fiber.interrupt(listing)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("discards a local credential read when the desktop selection changes", () =>
  Effect.gen(function* () {
    const desktop = yield* config
    const reading = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<Redacted.Redacted<string>>()
    let selection: CoordinatorSettings = { type: "local" }
    const move = yield* makeCoordinatorMove(
      desktop,
      service,
      {
        ...service,
        token: Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(answer))
      },
      () => selection,
      () => {}
    )
    const pending = yield* Effect.forkChild(Effect.flip(move.token(undefined)))
    yield* Deferred.await(reading)
    selection = team
    yield* Deferred.succeed(answer, Redacted.make("stale"))
    assert.include(yield* Fiber.join(pending), { reason: "settings" })
  }).pipe(Effect.provide(NodeServices.layer))
)
