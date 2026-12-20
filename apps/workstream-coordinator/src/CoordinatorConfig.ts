import { dataDirectory } from "@kunkodo/data-directory"
import { AllowedOrigin } from "@kunkodo/local-server"
import { AgentName } from "@kunkodo/protocol"
import { Config, Context, Effect, Layer } from "effect"
import { userInfo } from "node:os"

// The name that the engineer's entries are written under when none is set.
const osUserName = Effect.try(() => userInfo().username).pipe(
  Effect.map((name) => (name === "" ? "engineer" : name)),
  // Some systems have no user record for the process: the name only labels
  // the engineer's own entries, so a placeholder will do.
  Effect.orElseSucceed(() => "engineer")
)

/**
 * The Coordinator's settings, read from the environment:
 *
 * - `KUNKODO_COORDINATOR_PORT`: HTTP port on 127.0.0.1 (default 7430).
 * - `KUNKODO_COORDINATOR_ALLOWED_ORIGINS`: additional web origins,
 *   separated by commas. Empty by default.
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file lives in its
 *   `workstream-coordinator` folder. Defaults to the OS app-data location
 *   (decision 0031, see `@kunkodo/data-directory`).
 * - `KUNKODO_ENGINEER_NAME`: the name of the person who uses the desktop app,
 *   written as the author of what they write and review
 *   (workstream-coordinator-core 0014). Defaults to the OS user name.
 */
export class CoordinatorConfig extends Context.Service<
  CoordinatorConfig,
  {
    readonly port: number
    readonly allowedOrigins: ReadonlyArray<string>
    readonly dataDir: string
    // Held to an agent's name's limits, so that no author name makes a change
    // larger than the log takes.
    readonly engineerName: typeof AgentName.Type
  }
>()("kunkodo/workstream-coordinator/CoordinatorConfig") {
  static readonly layer = Layer.effect(
    CoordinatorConfig,
    Effect.gen(function* () {
      const port = yield* Config.Port("KUNKODO_COORDINATOR_PORT").pipe(Config.withDefault(7430))
      const allowedOrigins = yield* Config.Array(
        AllowedOrigin,
        "KUNKODO_COORDINATOR_ALLOWED_ORIGINS"
      ).pipe(Config.withDefault([]))
      const dataDir = yield* dataDirectory("workstream-coordinator")
      const engineerName = yield* Config.schema(AgentName, "KUNKODO_ENGINEER_NAME").pipe(
        Config.withDefault(yield* osUserName)
      )
      return CoordinatorConfig.of({ port, allowedOrigins, dataDir, engineerName })
    })
  )
}
