import { NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { AgentManagerLive } from "./Server.ts"

NodeRuntime.runMain(Layer.launch(AgentManagerLive))
