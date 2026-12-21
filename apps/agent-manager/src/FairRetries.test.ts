import { assert, it } from "@effect/vitest"
import { Effect, Fiber, Latch } from "effect"
import { TestClock } from "effect/testing"
import { nextToTry, retryDelay, serveFairly } from "./FairRetries.ts"

const failures = (known: Record<string, { count: number; at: number }>) => ({
  get: (key: string) => known[key]
})

const same = (item: string) => item

it("takes a session with no failure first, then the earliest retry that is due", () => {
  const items = ["a", "b", "c"]
  assert.deepStrictEqual(
    nextToTry(items, same, failures({ a: { count: 1, at: 5 }, b: { count: 3, at: 1 } }), 10),
    { item: "c" }
  )
  assert.deepStrictEqual(
    nextToTry(["a", "b"], same, failures({ a: { count: 1, at: 5 }, b: { count: 3, at: 1 } }), 10),
    { item: "b" }
  )
  // Ties in the order given: the oldest work first.
  assert.deepStrictEqual(nextToTry(["a", "b"], same, failures({}), 10), { item: "a" })
  assert.deepStrictEqual(
    nextToTry(["a", "b"], same, failures({ a: { count: 1, at: 20 }, b: { count: 1, at: 15 } }), 10),
    { wakeAt: 15 }
  )
  assert.deepStrictEqual(nextToTry([], same, failures({}), 10), {})
})

it("doubles the wait with each failure in a row, up to 30 seconds", () => {
  assert.deepStrictEqual(
    [1, 2, 3, 4, 5, 6, 7].map(retryDelay),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000]
  )
})

it.effect("keeps serving a healthy session while two fail slowly", () =>
  Effect.gen(function* () {
    const changed = yield* Latch.make()
    const tries: string[] = []
    let healthyDue = true
    const worker = yield* Effect.forkChild(
      serveFairly({
        name: "test worker",
        due: Effect.sync(() => ["slow a", "slow b", ...(healthyDue ? ["healthy"] : [])]),
        keyOf: (item: string) => item,
        run: (item) =>
          Effect.gen(function* () {
            tries.push(item)
            if (item === "healthy") {
              healthyDue = false
              return
            }
            yield* Effect.sleep("1500 millis")
            return yield* Effect.fail("It failed")
          }),
        changed
      })
    )
    // Each slow failure takes 1.5 s; the healthy session is served after
    // both have failed once, and the waits go on from when each failed.
    for (let step = 0; step < 40; step++) yield* TestClock.adjust("500 millis")
    yield* Fiber.interrupt(worker)
    assert.deepStrictEqual(tries.slice(0, 3), ["slow a", "slow b", "healthy"])
    assert.isBelow(tries.filter((item) => item === "slow a").length, 6)
  })
)
