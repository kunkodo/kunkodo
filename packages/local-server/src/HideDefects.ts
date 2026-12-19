import { Effect, Layer } from "effect"
import { RpcMiddleware } from "effect/rpc"

/** Logs the details of a defect and returns a generic message to the client. */
export class HideDefects extends RpcMiddleware.Service<HideDefects>()(
  "kunkodo/local-server/HideDefects"
) {
  static readonly layer = (serviceName: string) =>
    Layer.succeed(
      HideDefects,
      HideDefects.of((call, { rpc }) =>
        call.pipe(
          Effect.catchDefect((defect) =>
            Effect.logError(`${rpc._tag} failed unexpectedly`, defect).pipe(
              Effect.andThen(
                Effect.die(`Something went wrong in the ${serviceName}. Its log has the details.`)
              )
            )
          )
        )
      )
    )
}
