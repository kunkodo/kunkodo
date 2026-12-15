import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "../test/SchemaAssertions.ts"
import { PermissionRequestId, SessionId, ToolCallId } from "./Ids.ts"
import { PermissionOutcome, PermissionRequest } from "./Permission.ts"

const request: PermissionRequest = {
  id: PermissionRequestId.make("01a27717-87aa-71ce-9bc3-15f47b72d671"),
  sessionId: SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e"),
  title: "Run tests?",
  description: "Run the project test suite",
  subject: {
    type: "tool_call",
    toolCall: { toolCallId: ToolCallId.make("call-1"), kind: "execute" }
  },
  options: [
    { optionId: "yes", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Allow for session", kind: "allow_always" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
    { optionId: "never", name: "Reject for session", kind: "reject_always" }
  ]
}

describe("Permissions", () => {
  it.effect("round-trips a tool request, all option kinds and both outcomes", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(PermissionRequest, request)
      yield* assertRoundTrip(PermissionOutcome, { outcome: "selected", optionId: "yes" })
      yield* assertRoundTrip(PermissionOutcome, { outcome: "cancelled" })
    })
  )

  it.effect("keeps an option kind from a newer version", () =>
    assertRoundTrip(PermissionRequest, {
      ...request,
      options: [...request.options, { optionId: "day", name: "Allow today", kind: "allow_day" }]
    })
  )

  it.effect("keeps a request about a subject from a newer version", () =>
    Effect.gen(function* () {
      const subject = { type: "plan", plan: "Rewrite it" }
      const { subject: kept } = yield* Schema.decodeUnknownEffect(PermissionRequest)({
        ...request,
        subject
      })
      assert.deepStrictEqual(kept, { type: "unknown", raw: subject })
    })
  )

  it.effect("rejects ambiguous options and invalid selections", () =>
    Effect.gen(function* () {
      yield* assertRejected(PermissionRequest, { ...request, options: [] })
      yield* assertRejected(PermissionRequest, {
        ...request,
        options: [...request.options, request.options[0]]
      })
      yield* assertRejected(PermissionRequest, { ...request, subject: { type: "tool_call" } })
      yield* assertRejected(PermissionOutcome, { outcome: "selected" })
      yield* assertRejected(PermissionOutcome, { outcome: "approved" })
    })
  )
})
