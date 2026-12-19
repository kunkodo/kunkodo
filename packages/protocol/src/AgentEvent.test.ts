import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { AgentEvent, AgentEventInput, PromptOrigin } from "./AgentEvent.ts"
import { EntryId, UserMessageId, WorkstreamId } from "./Ids.ts"
import { SessionUpdate } from "./SessionUpdate.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const decisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const newDecisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d672")
const author = { type: "person", name: "Engineer" } as const

const disputed: AgentEventInput = {
  type: "decision_disputed",
  workstreamId,
  decisionId,
  author,
  reason: "Not what we agreed."
}
const superseded: AgentEventInput = {
  type: "decision_superseded",
  workstreamId,
  decisionId,
  author,
  newDecisionId,
  choice: "Use Postgres."
}

describe("Events for an agent", () => {
  it.effect("round-trip both kinds, and refuse what a client cannot send", () =>
    Effect.gen(function* () {
      yield* assertRoundTrip(AgentEventInput, disputed)
      yield* assertRoundTrip(AgentEventInput, { ...disputed, reason: "" })
      yield* assertRoundTrip(AgentEventInput, superseded)
      yield* assertRejected(AgentEventInput, { ...superseded, choice: "" })
      yield* assertRejected(AgentEventInput, { ...disputed, reason: "x".repeat(100_001) })
      yield* assertRejected(AgentEventInput, { ...disputed, type: "decision_flagged" })
    })
  )

  it.effect("keep an event of a later version, and an origin of one", () =>
    Effect.gen(function* () {
      const later = { type: "decision_flagged", workstreamId, decisionId, author }
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(AgentEvent)(later), {
        type: "unknown",
        raw: later
      })
      yield* assertRoundTrip(PromptOrigin, { type: "event", event: superseded })
      const other = { type: "subscription", id: "s" }
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(PromptOrigin)(other), {
        type: "unknown",
        raw: other
      })
    })
  )

  it.effect("go with the prompt's user message, which an older client reads as one", () =>
    Effect.gen(function* () {
      const message: SessionUpdate = {
        sessionUpdate: "user_message",
        messageId: UserMessageId.make("01a27717-87aa-71ce-9bc3-15f47b72d673"),
        content: [{ type: "text", text: "<kunkodo-event>" }],
        origin: { type: "event", event: disputed }
      }
      yield* assertRoundTrip(SessionUpdate, message)
      const older = Schema.Struct({
        sessionUpdate: Schema.Literal("user_message"),
        messageId: UserMessageId,
        content: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown)))
      })
      const read = yield* Schema.decodeUnknownEffect(older)(message)
      assert.isFalse("origin" in read)
      assert.strictEqual(read.sessionUpdate, "user_message")
    })
  )
})
