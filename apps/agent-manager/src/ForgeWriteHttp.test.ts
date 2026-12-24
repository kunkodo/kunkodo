import { assert, it } from "@effect/vitest"
import { Clock, ConfigProvider, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { ForgeWriteFetch, ForgeWriteHttp } from "./ForgeWriteHttp.ts"
import { TestStores } from "./test/TestStores.ts"

const key = { provider: "github", host: "github.com" } as const
const httpOver = (fetch: Layer.Layer<ForgeWriteFetch>) =>
  ForgeWriteHttp.layer.pipe(Layer.provide([fetch, TestStores]))
const counter = () => {
  let count = 0
  return Effect.sync(() => ++count)
}

it.effect(
  "serializes writes and spaces GitHub mutations while honouring 429 and secondary limits",
  () =>
    Effect.gen(function* () {
      const clock = yield* Clock.clockWith(Effect.succeed)
      const timestamps: number[] = []
      const responses = [
        new Response(null, { status: 429, headers: { "retry-after": "4" } }),
        Response.json(
          { message: "Secondary rate limit" },
          { status: 403, headers: { "retry-after": "2" } }
        )
      ]
      const fake = Layer.succeed(ForgeWriteFetch, async () => {
        timestamps.push(clock.currentTimeMillisUnsafe())
        return responses.shift() ?? new Response(null, { status: 204 })
      })
      yield* Effect.gen(function* () {
        const http = yield* ForgeWriteHttp
        const api = http.connect(key, { base: http.origin(key.host, "api.github.com") })
        const first = yield* Effect.forkChild(
          http.serialized(key.host, api.request("POST", "/first", {}), counter())
        )
        const second = yield* Effect.forkChild(
          http.serialized(key.host, api.request("POST", "/second", {}), counter())
        )
        yield* TestClock.adjust("8 seconds")
        yield* Fiber.join(first)
        yield* Fiber.join(second)
        assert.lengthOf(timestamps, 4)
        assert.isAtLeast(timestamps[1]! - timestamps[0]!, 4000)
        assert.isAtLeast(timestamps[2]! - timestamps[1]!, 2000)
        assert.isAtLeast(timestamps[3]! - timestamps[2]!, 1000)
      }).pipe(Effect.provide(httpOver(fake)))
    })
)

it.effect("waits a bounded number of times for repeated rate limiting", () =>
  Effect.gen(function* () {
    let count = 0
    const fake = Layer.succeed(ForgeWriteFetch, async () => {
      count++
      return new Response(null, { status: 429, headers: { "retry-after": "2" } })
    })
    yield* Effect.gen(function* () {
      const http = yield* ForgeWriteHttp
      const api = http.connect(key, { base: http.origin(key.host, "api.github.com") })
      const writing = yield* Effect.forkChild(
        http.serialized(key.host, api.request("POST", "/test", {}), counter()).pipe(Effect.flip)
      )
      yield* TestClock.adjust("10 seconds")
      assert.strictEqual((yield* Fiber.join(writing))._tag, "ForgeWriteRefused")
      assert.strictEqual(count, 3)
    }).pipe(Effect.provide(httpOver(fake)))
  })
)

it.effect("keeps the latest of two limits, whichever answer comes last", () =>
  Effect.gen(function* () {
    const read = Promise.withResolvers<void>()
    let sent = 0
    const fake = Layer.succeed(ForgeWriteFetch, async (input) => {
      sent += 1
      const reading = String(input).endsWith("/read")
      if (reading) await read.promise
      return new Response(null, {
        status: 429,
        headers: { "retry-after": reading ? "60" : "7200" }
      })
    })
    yield* Effect.gen(function* () {
      const http = yield* ForgeWriteHttp
      const api = http.connect(key, { base: http.origin(key.host, "api.github.com") })
      const reading = yield* Effect.forkChild(Effect.flip(api.request("GET", "/read")), {
        startImmediately: true
      })
      yield* Effect.flip(api.request("POST", "/write", {}))
      read.resolve()
      yield* Fiber.join(reading)
      yield* TestClock.adjust("61 seconds")
      yield* Effect.flip(api.request("GET", "/read"))
      assert.strictEqual(sent, 2)
    }).pipe(Effect.provide(httpOver(fake)))
  })
)

it.effect("uses only the configured loopback origin and refuses redirects", () =>
  Effect.gen(function* () {
    const requests: Request[] = []
    const fake = Layer.succeed(ForgeWriteFetch, async (input, init) => {
      requests.push(new Request(input, init))
      return new Response(null, { status: 301, headers: { location: "http://untrusted.example" } })
    })
    const config = ConfigProvider.fromEnv({
      env: { KUNKODO_FORGE_LOOPBACK_ORIGINS: '{"github.com":"http://127.0.0.1:8111"}' }
    })
    yield* Effect.gen(function* () {
      const http = yield* ForgeWriteHttp
      const api = http.connect(key, {
        base: http.origin(key.host, "api.github.com"),
        authorization: "Bearer fake-token"
      })
      const result = yield* api.request("POST", "/test", {}).pipe(Effect.flip)
      assert.strictEqual(result._tag, "ForgeWriteRefused")
      assert.lengthOf(requests, 1)
      assert.strictEqual(requests[0]?.url, "http://127.0.0.1:8111/test")
      assert.strictEqual(requests[0]?.redirect, "manual")
    }).pipe(Effect.provide(httpOver(fake).pipe(Layer.provide(ConfigProvider.layer(config)))))
  })
)

it.effect("starts the next GitHub mutation a second after the first response", () =>
  Effect.gen(function* () {
    const clock = yield* Clock.clockWith(Effect.succeed)
    const reply = Promise.withResolvers<void>()
    let answeredAt = 0
    let secondAt = 0
    const fake = Layer.succeed(ForgeWriteFetch, async (input) => {
      if (String(input).endsWith("/first")) {
        await reply.promise
        answeredAt = clock.currentTimeMillisUnsafe()
      } else secondAt = clock.currentTimeMillisUnsafe()
      return new Response(null, { status: 204 })
    })
    yield* Effect.gen(function* () {
      const http = yield* ForgeWriteHttp
      const api = http.connect(key, { base: http.origin(key.host, "api.github.com") })
      const first = yield* Effect.forkChild(
        http.serialized(key.host, api.request("POST", "/first", {}), counter())
      )
      yield* TestClock.adjust("300 millis")
      reply.resolve()
      yield* Fiber.join(first)
      const second = yield* Effect.forkChild(
        http.serialized(key.host, api.request("POST", "/second", {}), counter())
      )
      yield* TestClock.adjust("1 second")
      yield* Fiber.join(second)
      assert.strictEqual(secondAt - answeredAt, 1000)
    }).pipe(Effect.provide(httpOver(fake)))
  })
)
