import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { ManagerCoordinatorRpcs } from "./index.ts"

describe("ManagerCoordinatorRpcs", () => {
  it("acts for a named session on every call other than Health and the event stream", () => {
    assert.deepStrictEqual([...ManagerCoordinatorRpcs.requests.keys()].toSorted(), [
      "AttachStartedSession",
      "CreateSessionWorkstream",
      "EndSessionSubscriptions",
      "Events",
      "FindSessionWorkstream",
      "GetWorkstream",
      "Health",
      "ListEntries",
      "ListSubscriptions",
      "ListWorkstreams",
      "ReportEventDelivery",
      "Subscribe",
      "Unsubscribe",
      "WriteSessionCheck",
      "WriteSessionEntry",
      "WriteSessionEvidence",
      "WriteSessionPointer"
    ])
    // The Agent Manager reads every session's events, and delivers its own.
    assert.deepStrictEqual(
      [...ManagerCoordinatorRpcs.requests.values()]
        .filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema))
        .map((rpc) => rpc._tag),
      ["Events"]
    )
    for (const rpc of ManagerCoordinatorRpcs.requests.values()) {
      if (rpc._tag === "Health" || rpc._tag === "Events") continue
      assert.notStrictEqual<unknown>(rpc.successSchema, Schema.Void, rpc._tag)
      const payload = rpc.payloadSchema as Schema.Top & { readonly fields?: object }
      const fields = payload.fields ?? {}
      assert.isTrue("sessionId" in fields || "session" in fields, rpc._tag)
    }
  })
})
