import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { RetryNow } from "./RetryNow.ts"

describe("RetryNow", () => {
  it.effect("waits out the backoff, unless asked to go now", () =>
    Effect.gen(function* () {
      const retry = new RetryNow()
      let attempts = 0
      const attempt = Effect.suspend(() => {
        attempts++
        return Effect.fail("refused")
      })
      const fiber = yield* attempt.pipe(
        Effect.retry(retry.policy),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Effect.yieldNow
      assert.strictEqual(attempts, 1)
      // The backoff's own wait: 500 ms.
      yield* TestClock.adjust("499 millis")
      assert.strictEqual(attempts, 1)
      yield* TestClock.adjust("1 millis")
      assert.strictEqual(attempts, 2)
      // Asked to go now: no wait for the next 750 ms.
      assert.isTrue(retry.now())
      yield* Effect.yieldNow
      assert.strictEqual(attempts, 3)
      yield* Fiber.interrupt(fiber)
      // Nothing waits now.
      assert.isFalse(retry.now())
    })
  )
})
