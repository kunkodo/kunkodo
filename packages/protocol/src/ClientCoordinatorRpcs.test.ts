import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { ClientCoordinatorRpcs, EntryId, ReviewConflict, WorkstreamId } from "./index.ts"

const requests = [...ClientCoordinatorRpcs.requests.values()]

describe("ClientCoordinatorRpcs", () => {
  // A success that is `Void` can never get a field (protocol AGENTS.md).
  it("answers every call but Health with a struct, and streams changes and transcripts", () => {
    for (const rpc of requests) {
      assert.notStrictEqual<unknown>(rpc.successSchema, Schema.Void, rpc._tag)
    }
    assert.deepStrictEqual(
      requests.filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema)).map((rpc) => rpc._tag),
      ["TranscriptUpdates", "Changes"]
    )
  })

  it("takes an idempotency key on every write", () => {
    for (const tag of [
      "CreateWorkstream",
      "UpdateWorkstream",
      "WriteEntry",
      "AttachSession",
      "DetachSession",
      "Subscribe",
      "Unsubscribe",
      "DismissEvent"
    ]) {
      const rpc = ClientCoordinatorRpcs.requests.get(tag)
      assert.isDefined(rpc, tag)
      const payload = rpc.payloadSchema as Schema.Top & { readonly fields?: object }
      assert.property(payload.fields, "idempotencyKey", tag)
    }
  })

  it.effect("takes how far the engineer had read with a review, and can refuse it", () =>
    Effect.gen(function* () {
      const rpc = ClientCoordinatorRpcs.requests.get("WriteEntry")
      assert.isDefined(rpc)
      const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
      const decisionId = EntryId.make("01a27717-87aa-71ce-9bc3-15f47b72d672")
      const write = {
        workstreamId,
        idempotencyKey: "k",
        entry: { type: "review", verdict: "approve", targets: [decisionId], text: "" }
      } as const
      // An older client omits it.
      yield* assertRoundTrip(rpc.payloadSchema, write)
      yield* assertRoundTrip(rpc.payloadSchema, { ...write, seenThrough: 12 })
      // Whether to tell the agent of a dispute or supersede (events-integrations 0003).
      yield* assertRoundTrip(rpc.payloadSchema, { ...write, tellAgent: true })
      yield* assertRejected(rpc.payloadSchema, { ...write, seenThrough: -1 })
      yield* assertRoundTrip(rpc.errorSchema, new ReviewConflict({ decisionIds: [decisionId] }))
    })
  )

  it.effect("needs a change to update a workstream", () =>
    Effect.gen(function* () {
      const rpc = ClientCoordinatorRpcs.requests.get("UpdateWorkstream")
      assert.isDefined(rpc)
      const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
      yield* assertRejected(rpc.payloadSchema, { workstreamId, idempotencyKey: "k" })
      yield* assertRoundTrip(rpc.payloadSchema, {
        workstreamId,
        stage: "done",
        idempotencyKey: "k"
      })
      yield* assertRejected(rpc.payloadSchema, {
        workstreamId,
        stage: "archived",
        idempotencyKey: "k"
      })
    })
  )
})
