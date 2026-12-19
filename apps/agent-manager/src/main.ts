import { NodeRuntime } from "@effect/platform-node"
import { Effect } from "effect"
import { AgentManagerLive } from "./Server.ts"
import { Shutdown } from "@kunkodo/local-server"

// The desktop app runs this with Electron's binary as Node. Every process that
// this one starts, and what they start, would be Node too: it goes at once.
// The agents and git also go without the other launch settings
// (`launchSettings` in `drivers/AgentEnvironment.ts`).
delete process.env["ELECTRON_RUN_AS_NODE"]

// What a closing terminal sends. Without this it would end the process at once
// and leave its agents running. `runMain` stops in order on SIGINT and SIGTERM.
process.on("SIGHUP", () => process.emit("SIGTERM"))

// It runs until a signal, or until a client asks it to stop (`Shutdown`). Either
// way the server's layer is released, which stops it in order.
NodeRuntime.runMain(
  Effect.gen(function* () {
    const shutdown = yield* Shutdown
    yield* shutdown.requested
  }).pipe(Effect.provide(AgentManagerLive))
)
