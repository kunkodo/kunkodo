import { assert, layer } from "@effect/vitest"
import { Effect, Fiber, References } from "effect"
import { Shutdown } from "./Shutdown.ts"

layer(Shutdown.layer("Agent Manager"), { buildPerTest: true })("Shutdown", (it) => {
  it.effect("waits until a stop is asked for, once or more", () =>
    Effect.gen(function* () {
      const shutdown = yield* Shutdown
      const waiting = yield* shutdown.requested.pipe(Effect.forkChild({ startImmediately: true }))
      assert.isUndefined(waiting.pollUnsafe())
      yield* shutdown.request
      yield* shutdown.request
      yield* Fiber.join(waiting)
      // Later waiters see the stop too.
      yield* shutdown.requested
    }).pipe(Effect.provideService(References.MinimumLogLevel, "None"))
  )
})
