import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { MachineId } from "@kunkodo/protocol"
import { Effect, FileSystem } from "effect"
import { join } from "node:path"
import { readCoordinatorSettings, writeCoordinatorSettings } from "./CoordinatorSettings.ts"

it.effect("defaults to solo and persists a normalized team address and machine id", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = join(yield* fs.makeTempDirectoryScoped(), "desktop")
    assert.deepStrictEqual(yield* readCoordinatorSettings(directory), { type: "local" })
    const machineId = MachineId.make("01a2a399-c3c7-7787-936f-2593fcbeb201")
    yield* writeCoordinatorSettings(directory, {
      type: "team",
      url: "wss://Team.example/",
      machineId
    })
    assert.deepStrictEqual(yield* readCoordinatorSettings(directory), {
      type: "team",
      url: "https://team.example",
      machineId
    })
    yield* writeCoordinatorSettings(directory, { type: "local" })
    assert.deepStrictEqual(yield* readCoordinatorSettings(directory), { type: "local" })
  }).pipe(Effect.provide(NodeServices.layer))
)
