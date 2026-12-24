import { assert, it } from "@effect/vitest"
import {
  ChangeLogId,
  EntryId,
  type ImportWorkstreamPageInput,
  SessionId,
  WorkstreamId,
  WorkstreamTransferRefused
} from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { coordinatorLayerWith } from "./test/FakeCoordinator.ts"
import { transferWorkstream } from "./WorkstreamTransfer.ts"

const workstreamId = WorkstreamId.make("01a2a399-c3c7-7787-936f-2593fcbeb201")
const sessionId = SessionId.make("01a2a399-c3c7-7787-936f-2593fcbeb202")
const transferId = "c6aa94ed-8eb3-43c4-9ddf-a2efbc44e5e3"
const snapshot = {
  changeLogId: ChangeLogId.make("01a2a399-c3c7-7787-936f-2593fcbeb203"),
  headCursor: 3,
  transcriptRevision: 1,
  pinRevision: 0
}
const header = {
  ...snapshot,
  workstream: {
    id: workstreamId,
    title: "Source",
    stage: "active",
    brief: "",
    links: [],
    createdAt: 1,
    updatedAt: 2
  }
}
const next = { section: "attachment", key: sessionId, cursor: 0 } as const
const attachment = {
  type: "attachment",
  attachment: { workstreamId, sessionId, attachedAt: 1 },
  events: 4
} as const
const target = {
  type: "decision",
  workstreamId,
  decisionId: EntryId.make("01a2a399-c3c7-7787-936f-2593fcbeb204")
} as const

it.effect("continues one snapshot and keeps follow targets in the desktop receipt", () =>
  Effect.gen(function* () {
    const sent: Array<typeof ImportWorkstreamPageInput.Type> = []
    const context = yield* Layer.build(
      coordinatorLayerWith({
        ExportWorkstream: (request) =>
          Effect.sync(() => {
            assert.strictEqual(request.workstreamId, workstreamId)
            if (request.after === undefined) return { header, records: [attachment], next }
            assert.deepStrictEqual(request.after, next)
            assert.deepStrictEqual(request.snapshot, snapshot)
            return { header, records: [{ type: "follow", sessionId, target }] }
          }),
        ImportWorkstreamPage: (page) =>
          Effect.sync(() => {
            sent.push(page)
            return {}
          }),
        FinishWorkstreamImport: (input) =>
          Effect.sync(() => {
            assert.deepStrictEqual(input, { transferId, pages: 2 })
            return { workstreamId, cursor: 10 }
          }),
        CancelWorkstreamImport: () => Effect.die("Unexpected cancellation")
      })
    )
    const client = Context.get(context, CoordinatorClient)
    const receipt = yield* transferWorkstream(client, client, workstreamId, transferId)
    assert.deepStrictEqual(
      sent.map(({ index, complete, records }) => ({ index, complete, records })),
      [
        { index: 0, complete: false, records: [attachment] },
        { index: 1, complete: true, records: [] }
      ]
    )
    assert.deepStrictEqual(receipt.sessions, [{ sessionId, follows: [target], events: 4 }])
  })
)

it.effect("cancels the staged import when the source refuses continuation", () =>
  Effect.gen(function* () {
    const cancelled: string[] = []
    const context = yield* Layer.build(
      coordinatorLayerWith({
        ExportWorkstream: ({ after }) =>
          after === undefined
            ? Effect.succeed({ header, records: [attachment], next })
            : Effect.fail(new WorkstreamTransferRefused({ reason: "source_changed" })),
        ImportWorkstreamPage: () => Effect.succeed({}),
        FinishWorkstreamImport: () => Effect.die("Unexpected finish"),
        CancelWorkstreamImport: (request) =>
          Effect.sync(() => {
            cancelled.push(request.transferId)
            return {}
          })
      })
    )
    const client = Context.get(context, CoordinatorClient)
    const refusal = yield* transferWorkstream(client, client, workstreamId, transferId).pipe(
      Effect.flip
    )
    assert.include(refusal, { reason: "source_changed" })
    assert.deepStrictEqual(cancelled, [transferId])
  })
)
