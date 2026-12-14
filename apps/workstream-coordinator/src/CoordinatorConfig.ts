import { Config, Context, Effect, Layer } from "effect"

/**
 * The Coordinator's settings, read from the environment:
 *
 * - `KUNKODO_COORDINATOR_PORT`: HTTP port (default 7430).
 * - `KUNKODO_COORDINATOR_DATA_DIR`: where its SQLite file lives (default
 *   `.kunkodo-data/workstream-coordinator` under the working directory).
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
      const dataDir = yield* Config.String("KUNKODO_COORDINATOR_DATA_DIR").pipe(
        Config.withDefault(".kunkodo-data/workstream-coordinator")
      )
      return CoordinatorConfig.of({ port, dataDir })
    })
  )
}
