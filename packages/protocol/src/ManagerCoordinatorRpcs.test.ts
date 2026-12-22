import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { ManagerCoordinatorRpcs } from "./index.ts"

describe("ManagerCoordinatorRpcs", () => {
  it("acts for a named session or enablement on every call but Health and the open reads", () => {
    assert.deepStrictEqual([...ManagerCoordinatorRpcs.requests.keys()].toSorted(), [
      "AttachStartedSession",
      "CreateSessionWorkstream",
      "EndSessionSubscriptions",
      "EndWorkflowSubscription",
      "Events",
      "FindSessionWorkstream",
      "GetWorkflow",
      "GetWorkstream",
      "Health",
      "IsWorkflowItemLinked",
      "ListEntries",
      "ListJiraSites",
      "ListSubscriptions",
      "ListWorkflows",
      "ListWorkstreams",
      "ReportEventDelivery",
      "ReportWorkflowEventDelivery",
      "Subscribe",
      "SubscribeWorkflow",
      "Unsubscribe",
      "WriteSessionCheck",
      "WriteSessionEntry",
      "WriteSessionEvidence",
      "WriteSessionPointer",
      "WriteWorkflowPointer",
      "WriteWorkflowVersion"
    ])
    // The Agent Manager reads every session's events, and delivers its own.
    assert.deepStrictEqual(
      [...ManagerCoordinatorRpcs.requests.values()]
        .filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema))
        .map((rpc) => rpc._tag),
      ["Events"]
    )
    for (const rpc of ManagerCoordinatorRpcs.requests.values()) {
      if (
        [
          "Health",
          "Events",
          "ListWorkflows",
          "GetWorkflow",
          "ListJiraSites",
          "IsWorkflowItemLinked"
        ].includes(rpc._tag)
      )
        continue
      assert.notStrictEqual<unknown>(rpc.successSchema, Schema.Void, rpc._tag)
      const payload = rpc.payloadSchema as Schema.Top & { readonly fields?: object }
      const fields = payload.fields ?? {}
      assert.isTrue(
        "sessionId" in fields || "session" in fields || "enablementId" in fields,
        rpc._tag
      )
    }
  })
})
