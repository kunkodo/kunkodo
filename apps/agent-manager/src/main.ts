import { NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { AgentManagerLive } from "./Server.ts"

// What a closing terminal sends. Without this it would end the process at once
// and leave its agents running. `runMain` stops in order on SIGINT and SIGTERM.
process.on("SIGHUP", () => process.emit("SIGTERM"))

NodeRuntime.runMain(Layer.launch(AgentManagerLive))
