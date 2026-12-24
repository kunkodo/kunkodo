import { assert, layer } from "@effect/vitest"
import { ChangeLogId, EntryId, WorkstreamId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { ChangeLog } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { TeamStore } from "./TeamStore.ts"
import { dialects } from "./test/Dialects.ts"
import { managed, newSessionId, storesOn, teammate, workflowDefinition } from "./test/TestStores.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"
import { WorkstreamTransfer } from "./WorkstreamTransfer.ts"

const workstream = {
  id: WorkstreamId.make("01a2a399-c3c7-7787-936f-2593fcbeb203"),
  title: "Transferred",
  brief: "",
  stage: "active",
  links: [],
  createdAt: 200,
  updatedAt: 500
} as const
const header = {
  workstream,
  changeLogId: ChangeLogId.make("01a2a399-c3c7-7787-936f-2593fcbeb204"),
  headCursor: 3,
  transcriptRevision: 0,
  pinRevision: 0
}
const transferId = "c6aa94ed-8eb3-43c4-9ddf-a2efbc44e5e3"
const setup = Effect.gen(function* () {
  const team = yield* TeamStore
  const principal = yield* teammate("Importer", "Laptop")
  const owner = {
    machine: principal.machineId,
    authorize: team.actor(principal).pipe(Effect.orDie)
  }
  return { team, owner, transfer: yield* WorkstreamTransfer, log: yield* ChangeLog }
})

for (const [dialect, sql] of dialects) {
  layer(storesOn(sql), { buildPerTest: true })(dialect, (it) => {
    it.effect("keeps staged pages private and rolls back the entire record on a conflict", () =>
      Effect.gen(function* () {
        const { transfer, owner, log } = yield* setup
        const head = yield* log.readHead
        const page = { header, transferId, index: 0, complete: false, records: [] }
        yield* transfer.stage(owner, page)
        yield* transfer.stage(owner, page)
        const refused = yield* transfer.finish(owner, { transferId, pages: 1 }).pipe(Effect.flip)
        assert.include(refused, { reason: "incomplete_transfer" })
        const entry = {
          id: EntryId.make("01a2a399-c3c7-7787-936f-2593fcbeb205"),
          workstreamId: workstream.id,
          author: { name: "Original author", type: "person" },
          createdAt: 201,
          body: { type: "note", text: "Original entry." }
        } as const
        yield* transfer.stage(owner, {
          ...page,
          index: 1,
          complete: true,
          records: [
            { type: "entry", entry },
            { type: "entry", entry }
          ]
        })
        const duplicate = yield* transfer.finish(owner, { transferId, pages: 2 }).pipe(Effect.flip)
        assert.include(duplicate, { reason: "record_conflict" })
        assert.strictEqual(yield* log.readHead, head)
        const missing = yield* (yield* WorkstreamStore)
          .getWorkstream(workstream.id)
          .pipe(Effect.flip)
        assert.strictEqual(missing._tag, "WorkstreamNotFound")
      })
    )
    it.effect("names a conflicting library version and leaves no partial workstream", () =>
      Effect.gen(function* () {
        const { transfer, owner, log } = yield* setup
        const library = yield* WorkflowStore
        const name = "Already saved"
        const { workflow, version } = yield* library.writeVersion(
          managed("existing", owner.machine),
          {
            session: { id: newSessionId(), turn: 1 },
            agent: "Claude",
            definition: workflowDefinition(name, { type: "manual" })
          }
        )
        const id = yield* (yield* IdGenerator).workflowId
        const head = yield* log.readHead
        yield* transfer.stage(owner, {
          header,
          transferId,
          index: 0,
          complete: true,
          records: [
            {
              type: "workflow",
              enablements: 1,
              workflow: { ...workflow, id },
              version: {
                ...version,
                workflowId: id,
                body: {
                  type: "data",
                  definition: {
                    ...workflowDefinition(name, { type: "manual" }),
                    trigger: { type: "manual" },
                    steps: [
                      {
                        id: "different",
                        type: "agent",
                        agent: "claude",
                        mode: "default",
                        prompt: "Something different.",
                        session: "new"
                      }
                    ]
                  }
                }
              }
            }
          ]
        })
        const refused = yield* transfer.finish(owner, { transferId, pages: 1 }).pipe(Effect.flip)
        assert.include(refused, { reason: "workflow_name_taken", workflowName: name })
        assert.strictEqual(yield* log.readHead, head)
      })
    )
  })
}
