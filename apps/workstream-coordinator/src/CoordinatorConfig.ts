import { dataDirectory } from "@kunkodo/data-directory"
import { AllowedOrigin } from "@kunkodo/local-server"
import { Config, Context, Effect, Layer } from "effect"

/**
 * The Coordinator's settings, read from the environment:
 *
 * - `KUNKODO_COORDINATOR_PORT`: HTTP port on 127.0.0.1 (default 7430).
 * - `KUNKODO_COORDINATOR_ALLOWED_ORIGINS`: additional web origins,
 *   separated by commas. Empty by default.
 * - `KUNKODO_DATA_DIR`: the Kunkodo data root; the SQLite file lives in its
 *   `workstream-coordinator` folder. Defaults to the OS app-data location
 *   (decision 0031, see `@kunkodo/data-directory`).
 */
export class CoordinatorConfig extends Context.Service<
  CoordinatorConfig,
  {
    readonly port: number
    readonly allowedOrigins: ReadonlyArray<string>
    readonly dataDir: string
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
      return CoordinatorConfig.of({ port, allowedOrigins, dataDir })
    })
  )
}
