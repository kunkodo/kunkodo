import { describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertEncodeRejected, assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import {
  MessageId,
  PermissionRequestId,
  PlanId,
  ProjectId,
  SessionId,
  ToolCallId,
  UserMessageId
} from "./Ids.ts"

describe("Protocol identifiers", () => {
  it.effect("requires UUIDv7 with RFC variant bits for Kunkodo ids", () =>
    Effect.gen(function* () {
      for (const id of [ProjectId, SessionId, PermissionRequestId, UserMessageId]) {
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
})
