import { assert, layer } from "@effect/vitest"
import {
  EnablementId,
  ManagerId,
  maxTranscriptBatch,
  type UploadTranscriptUpdate
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { EventStore } from "./EventStore.ts"
import { dialects } from "./test/Dialects.ts"
import { managed, newSessionId, storesOn, workflowDefinition } from "./test/TestStores.ts"
import { TranscriptStore } from "./TranscriptStore.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"
import { WorkstreamTransfer } from "./WorkstreamTransfer.ts"

const write = (key: string) => ({ scope: { client: true }, machine: null, key }) as const
const update = (cursor: number): UploadTranscriptUpdate => ({
  cursor,
  timestamp: cursor,
  updateJson: JSON.stringify({
    sessionUpdate: "notice",
    severity: "info",
    title: `Update ${cursor}`
  }),
  cut: null
})
const enablementId = EnablementId.make("01a2a399-c3c7-7787-936f-2593fcbeb211")

for (const [dialect, sql] of dialects) {
  layer(storesOn(sql), { buildPerTest: true })(dialect, (it) => {
    it.effect("pages a frozen transcript and reads a version named by an event subscription", () =>
      Effect.gen(function* () {
        const transfer = yield* WorkstreamTransfer
        const store = yield* WorkstreamStore
        const transcripts = yield* TranscriptStore
        const library = yield* WorkflowStore
        const events = yield* EventStore
        const sessionId = newSessionId()
        const { workstream } = yield* store.createWorkstream(write("create"), {
          title: "Page source"
        })
        const workstreamId = workstream.id
        yield* store.attachStartedSession(managed("attach"), sessionId, workstreamId)
        const { workflow, version } = yield* library.writeVersion(managed("definition"), {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          definition: workflowDefinition("Follow it")
        })
        yield* events.subscribeWorkflow(managed("enable"), {
          managerId: ManagerId.make("solo"),
          enablementId,
          workflowId: workflow.id,
          version: version.version,
          expectedRevision: 0,
          workstreamId,
          createdBy: { type: "person", name: "Engineer" }
        })
        yield* transcripts.upload(null, Effect.void, {
          sessionId,
          updates: [
            update(1),
            ...Array.from({ length: maxTranscriptBatch - 1 }, (_, i) => update(i + 2))
          ]
        })
        yield* transcripts.upload(null, Effect.void, { sessionId, updates: [update(17)] })
        const first = yield* transfer.read({ workstreamId }, Effect.void)
        const snapshot = first.header
        yield* transcripts.upload(null, Effect.void, { sessionId, updates: [update(18)] })
        const pages: number[][] = []
        let after = first.next
        let exportedVersion: typeof version | undefined
        while (after !== undefined) {
          const page = yield* transfer.read({ workstreamId, snapshot, after }, Effect.void)
          const cursors = page.records.flatMap((record) =>
            record.type === "transcript" ? [record.update.cursor] : []
          )
          if (cursors.length !== 0) pages.push(cursors)
          for (const record of page.records) {
            if (record.type === "workflow") {
              assert.strictEqual(record.enablements, 1)
              exportedVersion = record.version
            }
          }
          after = page.next
        }
        assert.deepStrictEqual(pages, [Array.from({ length: 16 }, (_, i) => i + 1), [17]])
        assert.deepStrictEqual(exportedVersion, version)
      })
    )

    it.effect("refuses continuation when the source changes", () =>
      Effect.gen(function* () {
        const transfer = yield* WorkstreamTransfer
        const store = yield* WorkstreamStore
        const {
          workstream: { id: workstreamId }
        } = yield* store.createWorkstream(write("create"), { title: "Before" })
        yield* store.attachStartedSession(managed("attach"), newSessionId(), workstreamId)
        const page = yield* transfer.read({ workstreamId }, Effect.void)
        assert(page.next !== undefined)
        yield* store.updateWorkstream(write("rename"), { workstreamId, title: "After" })
        const refused = yield* transfer
          .read(
            {
              workstreamId,
              snapshot: page.header,
              after: page.next
            },
            Effect.void
          )
          .pipe(Effect.flip)
        assert.include(refused, { reason: "source_changed" })
      })
    )
  })
}
