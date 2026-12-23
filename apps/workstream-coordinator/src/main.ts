import { NodeRuntime } from "@effect/platform-node"
import { Shutdown } from "@kunkodo/local-server"
import { Effect } from "effect"
import { CoordinatorLive } from "./Server.ts"
import { SingleProcess } from "./SingleProcess.ts"

process.on("SIGHUP", () => process.emit("SIGTERM"))

NodeRuntime.runMain(
  Effect.gen(function* () {
    const shutdown = yield* Shutdown
    const { lost } = yield* SingleProcess
    // Without its lock it must not go on: whatever runs it starts it again.
    yield* Effect.raceFirst(shutdown.requested, lost)
  }).pipe(Effect.provide(CoordinatorLive))
)
