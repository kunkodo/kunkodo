import { NodeRuntime } from "@effect/platform-node"
import { runCoordinator } from "./Server.ts"

process.on("SIGHUP", () => process.emit("SIGTERM"))

NodeRuntime.runMain(runCoordinator)
