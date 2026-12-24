import { readPrivateFile, writePrivateFile } from "@kunkodo/data-directory"
import { CoordinatorUrl, MachineId } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { join } from "node:path"

const settingsFile = "coordinator.json"

const Settings = Schema.Union([
  Schema.Struct({ type: Schema.Literal("local") }),
  Schema.Struct({ type: Schema.Literal("team"), url: CoordinatorUrl, machineId: MachineId })
])
export type CoordinatorSettings = typeof Settings.Type
const SettingsJson = Schema.fromJsonString(Settings)
const local: CoordinatorSettings = { type: "local" }

export const readCoordinatorSettings = Effect.fn("readCoordinatorSettings")(function* (
  directory: string
) {
  const text = yield* readPrivateFile(join(directory, settingsFile))
  return text === undefined ? local : yield* Schema.decodeEffect(SettingsJson)(text)
})

export const writeCoordinatorSettings = Effect.fn("writeCoordinatorSettings")(function* (
  directory: string,
  settings: CoordinatorSettings
) {
  const text = yield* Schema.encodeEffect(SettingsJson)(settings)
  return yield* writePrivateFile(directory, settingsFile, `${text}\n`)
})
