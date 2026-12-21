import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { ManagerCoordinatorRpcs } from "./index.ts"

describe("ManagerCoordinatorRpcs", () => {
  it("acts for a named session on every call other than Health", () => {
    assert.deepStrictEqual([...ManagerCoordinatorRpcs.requests.keys()].toSorted(), [
      "AttachStartedSession",
      "CreateSessionWorkstream",
      "FindSessionWorkstream",
      "GetWorkstream",
      "Health",
      "ListEntries",
      "ListWorkstreams",
      "WriteSessionCheck",
      "WriteSessionEntry"
    ])
    for (const rpc of ManagerCoordinatorRpcs.requests.values()) {
      if (rpc._tag === "Health") continue
      assert.notStrictEqual<unknown>(rpc.successSchema, Schema.Void, rpc._tag)
      const payload = rpc.payloadSchema as Schema.Top & { readonly fields?: object }
      const fields = payload.fields ?? {}
      assert.isTrue("sessionId" in fields || "session" in fields, rpc._tag)
    }
  })
})
