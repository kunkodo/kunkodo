import { dataDirectory } from "@kunkodo/protocol/DataDirectory"
import { Config, Context, Effect, Layer } from "effect"

/**
 * The Coordinator's settings, read from the environment:
 *
 * - `KUNKODO_COORDINATOR_PORT`: HTTP port (default 7430).
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file lives in its
 *   `workstream-coordinator` folder. Defaults to the OS app-data location
 *   (decision 0031, see `@kunkodo/protocol/DataDirectory`).
 */
export class CoordinatorConfig extends Context.Service<
  CoordinatorConfig,
  {
    readonly port: number
    readonly dataDir: string
  }
>()("kunkodo/workstream-coordinator/CoordinatorConfig") {
  static readonly layer = Layer.effect(
    CoordinatorConfig,
    Effect.gen(function* () {
      const port = yield* Config.Port("KUNKODO_COORDINATOR_PORT").pipe(Config.withDefault(7430))
      const dataDir = yield* dataDirectory("workstream-coordinator")
      return CoordinatorConfig.of({ port, dataDir })
    })
  )
}
