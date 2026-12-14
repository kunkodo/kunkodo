import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { HealthStatus } from "./Health.ts"

// Each wire schema must survive a trip through JSON text, which is what the
// RPC layer's JSON serialization does to it.
const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
  Effect.gen(function* () {
    const codec = Schema.fromJsonString(schema)
    const json = yield* Schema.encodeEffect(codec)(value)
    return yield* Schema.decodeEffect(codec)(json)
  })

describe("HealthStatus", () => {
  it.effect("round-trips through JSON", () =>
    Effect.gen(function* () {
      const health: HealthStatus = { status: "ok", version: "1.2.3" }
      assert.deepStrictEqual(yield* roundTrip(HealthStatus, health), health)
    })
  )

  it.effect("rejects a status other than ok", () =>
    Effect.gen(function* () {
      const error = yield* Schema.decodeUnknownEffect(HealthStatus)({
        status: "down",
        version: "1.2.3"
      }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SchemaError")
    })
  )
})
