import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { RpcSchema } from "effect/rpc"
import { ManagerCoordinatorRpcs } from "./index.ts"

describe("ManagerCoordinatorRpcs", () => {
  it("acts for a named session or enablement on every call but its machine's and the open reads", () => {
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
      "ListTranscriptSessions",
      "ListWorkflows",
      "ListWorkstreams",
      "ReportEventDelivery",
      "ReportForgeAccounts",
      "ReportWorkflowEventDelivery",
      "ReportWorkflowExportPin",
      "Subscribe",
      "SubscribeWorkflow",
      "TranscriptAttachments",
      "Unsubscribe",
      "UploadTranscript",
      "WriteSessionCheck",
      "WriteSessionEntry",
      "WriteSessionEvidence",
      "WriteSessionPointer",
      "WriteWorkflowPointer",
      "WriteWorkflowVersion"
    ])
    // The Agent Manager reads and delivers its machine's events.
    assert.deepStrictEqual(
      [...ManagerCoordinatorRpcs.requests.values()]
        .filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema))
        .map((rpc) => rpc._tag),
      ["TranscriptAttachments", "Events"]
    )
    for (const rpc of ManagerCoordinatorRpcs.requests.values()) {
      if (
        [
          "Health",
          "ReportForgeAccounts",
          "Events",
          "ListWorkflows",
          "GetWorkflow",
          "ListJiraSites",
          "ListTranscriptSessions",
          "TranscriptAttachments",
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
