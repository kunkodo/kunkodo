import { NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { CoordinatorLive } from "./Server.ts"

NodeRuntime.runMain(Layer.launch(CoordinatorLive))
