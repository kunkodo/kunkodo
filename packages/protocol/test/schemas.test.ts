import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Cursor, FeedEnvelope, HealthStatus } from "../src/index.ts"

// Each wire schema must survive a trip through JSON text, which is what the
// RPC layer's JSON serialization does to it.
const roundTrip = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: S["Type"]) =>
  Effect.gen(function* () {
    const codec = Schema.fromJsonString(schema)
    const json = yield* Schema.encodeEffect(codec)(value)
    return yield* Schema.decodeUnknownEffect(codec)(json)
  })

describe("protocol schemas", () => {
  it.effect("round-trips HealthStatus", () =>
    Effect.gen(function* () {
      const health: HealthStatus = { status: "ok", version: "1.2.3" }
      assert.deepStrictEqual(yield* roundTrip(HealthStatus, health), health)
    })
  )

  it.effect("round-trips a FeedEnvelope", () =>
    Effect.gen(function* () {
      const envelope: FeedEnvelope = {
        cursor: yield* Cursor.makeEffect(42),
        event: { _tag: "Placeholder" }
      }
      assert.deepStrictEqual(yield* roundTrip(FeedEnvelope, envelope), envelope)
    })
  )

  it.effect("rejects a cursor that is not an integer", () =>
    Effect.gen(function* () {
      const error = yield* Schema.decodeUnknownEffect(Cursor)(1.5).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SchemaError")
    })
  )
})
