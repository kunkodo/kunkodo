import { Context, Deferred, Effect, Layer } from "effect"

/** The authenticated Shutdown RPC asks the process to stop as on SIGTERM. */
export class Shutdown extends Context.Service<
  Shutdown,
  {
    /** Asks for the stop. Asking again changes nothing. */
    readonly request: Effect.Effect<void>
    /** Completes once a stop has been asked for. */
    readonly requested: Effect.Effect<void>
  }
>()("kunkodo/local-server/Shutdown") {
  static readonly layer = (serviceName: string) =>
    Layer.effect(
      Shutdown,
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>()
        return Shutdown.of({
          request: Effect.logInfo(`A client asked the ${serviceName} to stop.`).pipe(
            Effect.andThen(Deferred.succeed(asked, undefined)),
            Effect.asVoid
          ),
          requested: Deferred.await(asked)
        })
      })
    )
}
