import { NodeRuntime } from "@effect/platform-node"
import { Shutdown } from "@kunkodo/local-server"
import { Effect } from "effect"
import { CoordinatorLive } from "./Server.ts"

process.on("SIGHUP", () => process.emit("SIGTERM"))

NodeRuntime.runMain(
  Effect.gen(function* () {
    const shutdown = yield* Shutdown
    yield* shutdown.requested
  }).pipe(Effect.provide(CoordinatorLive))
)
