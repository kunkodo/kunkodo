import { describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  IdempotencyKey,
  MessageId,
  PermissionRequestId,
  QuestionRequestId,
  PlanId,
  ProjectId,
  SessionId,
  WorkstreamId,
  EntryId,
  ToolCallId,
  UserMessageId
} from "./Ids.ts"

describe("Protocol identifiers", () => {
  it.effect("requires UUIDv7 with RFC variant bits for Kunkodo ids", () =>
    Effect.gen(function* () {
      for (const id of [
        ProjectId,
        SessionId,
        PermissionRequestId,
        QuestionRequestId,
        UserMessageId,
        WorkstreamId,
        EntryId
      ]) {
        const value = yield* Schema.decodeEffect(id)("01a27717-87aa-71ce-9bc3-15f47b72d671")
        yield* assertRoundTrip(id, value)
        yield* assertRejected(id, value.toUpperCase())
        yield* assertEncodeRejected(id, value.toUpperCase())
        yield* assertRejected(id, "01a27717-87aa-41ce-9bc3-15f47b72d671")
        yield* assertRejected(id, "01a27717-87aa-71ce-0bc3-15f47b72d671")
        yield* assertRejected(id, "agent/123")
      }
    })
  )

  it.effect("keeps agent ids opaque", () =>
    Effect.gen(function* () {
      for (const id of [MessageId, ToolCallId, PlanId]) {
        yield* assertRoundTrip(id, id.make("agent/123"))
        yield* assertRejected(id, "")
        yield* assertRejected(id, 123)
      }
    })
  )

  it.effect("rejects idempotency keys that a store could confuse", () =>
    Effect.gen(function* () {
      for (const key of ["retry-1", "a\nb", "\u{1F600}".repeat(255), "\uD83D\uDE00"]) {
        yield* assertRoundTrip(IdempotencyKey, key)
      }
      // Half a surrogate pair has no UTF-8 form: each of these would be
      // stored as U+FFFD, and would then match the others.
      for (const key of ["\uD800", "\uDFFF", "a\uD83D", "\uDE00\uD83D", "\uD83D\uD83D\uDE00"]) {
        yield* assertRejected(IdempotencyKey, key)
        yield* assertEncodeRejected(IdempotencyKey, key)
      }
    })
  )
})
