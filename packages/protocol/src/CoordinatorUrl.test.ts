import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { CoordinatorUrl, isLoopbackCoordinator } from "./CoordinatorUrl.ts"

const read = Schema.decodeUnknownEffect(CoordinatorUrl)

it.effect("reads an address over TLS, or in the clear at a loopback address, as an origin", () =>
  Effect.gen(function* () {
    for (const [given, origin, local] of [
      ["https://team.example", "https://team.example", false],
      ["https://Team.example:443/", "https://team.example", false],
      ["wss://team.example:8443", "https://team.example:8443", false],
      ["http://127.0.0.1:7430/", "http://127.0.0.1:7430", true],
      ["ws://127.0.0.1:7430", "http://127.0.0.1:7430", true],
      ["http://[::1]:7430", "http://[::1]:7430", true],
      ["https://127.0.0.1:7430", "https://127.0.0.1:7430", true]
    ] as const) {
      const url = yield* read(given)
      assert.strictEqual(url, origin)
      assert.strictEqual(isLoopbackCoordinator(url), local)
    }
  })
)

it.effect(
  "refuses one in the clear elsewhere, or with more than an origin, without quoting it",
  () =>
    Effect.gen(function* () {
      for (const given of [
        "http://team.example",
        "ws://team.example:7430",
        "http://localhost:7430",
        "http://127.0.0.1.team.example",
        "http://192.168.1.5:7430",
        "https://ada:hunter2@team.example",
        "https://team.example/hunter2",
        "https://team.example?token=hunter2",
        "https://team.example#hunter2",
        "ftp://team.example",
        "team.example:7430",
        ""
      ]) {
        const { message } = yield* Effect.flip(read(given))
        assert.include(message, "Expected a Coordinator's address", given)
        assert.notInclude(message, "hunter2")
      }
    })
)
