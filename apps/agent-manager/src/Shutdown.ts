import { Context, Deferred, Effect, Layer } from "effect"

/**
 * A client's request that the Agent Manager stop (the `Shutdown` call). The
 * desktop app makes it to stop an Agent Manager that it may not have started:
 * to start its own newer one in place of an older one (client decision 0008),
 * or when the engineer chooses Stop Agent Manager. Only a client that proved
 * the token gets to make it, like any other call.
 *
 * `main.ts` runs the server until `requested` completes, and then stops it as
 * on SIGTERM. The call is answered first, if the connection lasts long enough.
 */
export class Shutdown extends Context.Service<
  Shutdown,
  {
    /** Asks for the stop. Asking again changes nothing. */
    readonly request: Effect.Effect<void>
    /** Completes once a stop has been asked for. */
    readonly requested: Effect.Effect<void>
  }
>()("kunkodo/agent-manager/Shutdown") {
  static readonly layer = Layer.effect(
    Shutdown,
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>()
      return Shutdown.of({
        request: Effect.logInfo("A client asked the Agent Manager to stop.").pipe(
          Effect.andThen(Deferred.succeed(asked, undefined)),
          Effect.asVoid
        ),
        requested: Deferred.await(asked)
      })
    })
  )
}
