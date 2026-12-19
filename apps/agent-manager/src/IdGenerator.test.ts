import { assert, describe, it } from "@effect/vitest"
import {
  PermissionRequestId,
  QuestionRequestId,
  ProjectId,
  SessionId,
  UserMessageId
} from "@kunkodo/protocol"
import { Effect, Layer, Schema } from "effect"
import { SecureRandom } from "effect/crypto"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"

// A SecureRandom that counts up from zero, so its bytes are the same on every run.
const seeded = () => {
  let next = 0
  return Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => Uint8Array.from({ length: size }, () => next++ % 256))
  )
}

const mintAll = Effect.gen(function* () {
  const ids = yield* IdGenerator
  return [
    yield* ids.projectId,
    yield* ids.sessionId,
    yield* ids.permissionRequestId,
    yield* ids.questionRequestId,
    yield* ids.userMessageId
  ] as const
})

// The first 48 bits of a UUIDv7 are its Unix time in milliseconds.
const timestampOf = (id: string) => Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16)

describe("IdGenerator", () => {
  it.effect("mints ids that match their protocol schemas", () =>
    Effect.gen(function* () {
      const [projectId, sessionId, permissionRequestId, questionRequestId, userMessageId] =
        yield* mintAll
      assert.isTrue(Schema.is(ProjectId)(projectId))
      assert.isTrue(Schema.is(SessionId)(sessionId))
      assert.isTrue(Schema.is(PermissionRequestId)(permissionRequestId))
      assert.isTrue(Schema.is(QuestionRequestId)(questionRequestId))
      assert.isTrue(Schema.is(UserMessageId)(userMessageId))
    }).pipe(Effect.provide(IdGenerator.layer))
  )

  it.effect("takes the time from the clock and sorts ids in the order they were made", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000)
      const sameMillisecond = yield* mintAll
      yield* TestClock.adjust("1 second")
      const later = yield* mintAll

      for (const id of sameMillisecond) assert.strictEqual(timestampOf(id), 1_800_000_000_000)
      for (const id of later) assert.strictEqual(timestampOf(id), 1_800_000_001_000)

      const made = [...sameMillisecond, ...later]
      assert.deepStrictEqual(made.toSorted(), made)
      assert.strictEqual(new Set(made).size, made.length)
    }).pipe(Effect.provide(IdGenerator.layer))
  )

  it.effect("mints the same ids again from the same random bytes and clock", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000)
      const first = yield* mintAll.pipe(
        Effect.provide(IdGenerator.layerNoDeps.pipe(Layer.provide(seeded())))
      )
      const second = yield* mintAll.pipe(
        Effect.provide(IdGenerator.layerNoDeps.pipe(Layer.provide(seeded())))
      )
      assert.deepStrictEqual(first, second)
      // 0x01a3185c5000 is the clock's time. The rest are the seeded bytes
      // 6 to 15, under the version and variant bits.
      assert.strictEqual(first[0], "01a3185c-5000-7607-8809-0a0b0c0d0e0f")
    })
  )
})
