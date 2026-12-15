import { assert } from "@effect/vitest"
import { Effect, Schema } from "effect"

// Exercise the JSON codec used by Effect RPC, including its schema transformations.
export const assertRoundTrip = Effect.fn("assertRoundTrip")(function* <
  S extends Schema.Codec<unknown, unknown>
>(schema: S, value: S["Type"]) {
  const codec = Schema.fromJsonString(Schema.toCodecJson(schema))
  const json = yield* Schema.encodeEffect(codec)(value)
  assert.deepStrictEqual(yield* Schema.decodeEffect(codec)(json), value)
})

export const assertRejected = Effect.fn("assertRejected")(function* (
  schema: Schema.Codec<unknown, unknown>,
  value: unknown
) {
  const error = yield* Schema.decodeUnknownEffect(schema)(value).pipe(Effect.flip)
  assert.strictEqual(error._tag, "SchemaError")
})

export const assertEncodeRejected = Effect.fn("assertEncodeRejected")(function* (
  schema: Schema.Codec<unknown, unknown>,
  value: unknown
) {
  const error = yield* Schema.encodeUnknownEffect(schema)(value).pipe(Effect.flip)
  assert.strictEqual(error._tag, "SchemaError")
})
