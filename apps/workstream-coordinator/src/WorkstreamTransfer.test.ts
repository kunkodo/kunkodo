import { assert, layer } from "@effect/vitest"
import {
  ChangeLogId,
  type Entry,
  EntryId,
  ProjectId,
  readWorkflowDefinition,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { ChangeLog } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { makeSessionMachines } from "./SessionMachines.ts"
import { SqlClient } from "effect/sql"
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
    it.effect("refuses entry session stamps owned by another machine without publishing", () =>
      Effect.gen(function* () {
        const { transfer, owner, log } = yield* setup
        const other = yield* teammate("Teammate", "Desktop")
        const sessionId = newSessionId()
        const machines = makeSessionMachines(yield* SqlClient.SqlClient)
        yield* machines.claim(sessionId, other.machineId)
        const head = yield* log.readHead
        const entry = {
          id: EntryId.make("01a2a399-c3c7-7787-936f-2593fcbeb206"),
          workstreamId: workstream.id,
          author: { name: "Original author", type: "agent" },
          createdAt: 201
        } as const
        const turn = { id: sessionId, turn: 1 }
        const decision: Entry = {
          ...entry,
          id: EntryId.make("01a2a399-c3c7-7787-936f-2593fcbeb208"),
          body: {
            type: "decision",
            choice: "Keep this.",
            rationale: "Recorded.",
            optionsRejected: "",
            authority: "own-call",
            needsReview: false,
            supersedes: [],
            links: []
          }
        }
        const records: ReadonlyArray<Entry> = [
          { ...entry, session: turn, body: { type: "note", text: "Original entry." } },
          { ...entry, body: { type: "check", checkedTurn: turn, undeclared: "", results: [] } },
          {
            ...entry,
            body: {
              type: "pointer",
              turn,
              toolCallId: ToolCallId.make("call_1"),
              action: "commented",
              link: { kind: "issue", target: "https://forge.example/team/repo/issues/1" }
            }
          },
          {
            ...entry,
            body: {
              type: "evidence",
              turn,
              decisions: [decision.id],
              lateDecisions: [],
              project: ProjectId.make("01a2a399-c3c7-7787-936f-2593fcbeb209"),
              commits: [],
              files: [],
              tests: [],
              cut: false,
              diff: "",
              span: { fromCursor: 1, toCursor: 1 }
            }
          }
        ]
        for (const stamped of records) {
          yield* transfer.stage(owner, {
            header,
            transferId,
            index: 0,
            complete: true,
            records:
              stamped.body.type === "evidence"
                ? [
                    { type: "entry", entry: decision },
                    { type: "entry", entry: stamped }
                  ]
                : [{ type: "entry", entry: stamped }]
          })
          const refused = yield* Effect.result(transfer.finish(owner, { transferId, pages: 1 }))
          assert.include(refused, { _tag: "Failure" })
          if (refused._tag === "Failure")
            assert.include(refused.failure, { reason: "record_conflict" })
          assert.strictEqual(yield* log.readHead, head)
          assert.isTrue(yield* machines.has(other.machineId, sessionId))
          yield* transfer.cancel(owner, transferId)
        }
      })
    )

    it.effect("replaces an abandoned transfer when the same owner starts a new one", () =>
      Effect.gen(function* () {
        const { transfer, owner } = yield* setup
        const first = { header, transferId, index: 0, complete: false, records: [] }
        const nextId = "5154c438-b5b7-4b46-be36-a8e84eafa7d1"
        yield* transfer.stage(owner, first)
        yield* transfer.stage(owner, { ...first, transferId: nextId, complete: true })
        const late = yield* transfer
          .stage(owner, { ...first, index: 1, complete: true })
          .pipe(Effect.flip)
        assert.include(late, { reason: "incomplete_transfer" })
        yield* transfer.cancel(owner, transferId)
        const receipt = yield* transfer.finish(owner, { transferId: nextId, pages: 1 })
        assert.strictEqual(receipt.workstreamId, workstream.id)
      })
    )

    it.effect("refuses a transfer id held by another machine and preserves both transfers", () =>
      Effect.gen(function* () {
        const { team, transfer, owner } = yield* setup
        const otherMachine = yield* teammate("Teammate", "Desktop")
        const other = {
          machine: otherMachine.machineId,
          authorize: team.actor(otherMachine).pipe(Effect.orDie)
        }
        const first = { header, transferId, index: 0, complete: true, records: [] }
        const second = {
          ...first,
          transferId: "5154c438-b5b7-4b46-be36-a8e84eafa7d1",
          header: {
            ...header,
            workstream: {
              ...workstream,
              id: WorkstreamId.make("01a2a399-c3c7-7787-936f-2593fcbeb210")
            }
          }
        }
        yield* transfer.stage(owner, first)
        yield* transfer.stage(other, second)
        const refused = yield* transfer.stage(other, { ...second, transferId }).pipe(Effect.flip)
        assert.include(refused, { reason: "invalid_page" })
        const firstReceipt = yield* transfer.finish(owner, { transferId, pages: 1 })
        const secondReceipt = yield* transfer.finish(other, {
          transferId: second.transferId,
          pages: 1
        })
        assert.strictEqual(firstReceipt.workstreamId, workstream.id)
        assert.strictEqual(secondReceipt.workstreamId, second.header.workstream.id)
      })
    )

    it.effect("refuses to move an attachment already present in another workstream", () =>
      Effect.gen(function* () {
        const { transfer, owner, log } = yield* setup
        const store = yield* WorkstreamStore
        const sessionId = newSessionId()
        const existing = yield* store.createWorkstream(
          { scope: { client: true }, machine: owner.machine, key: "existing" },
          { title: "Existing" }
        )
        yield* store.attachStartedSession(
          managed("attach", owner.machine),
          sessionId,
          existing.workstream.id
        )
        const head = yield* log.readHead
        yield* transfer.stage(owner, {
          header,
          transferId,
          index: 0,
          complete: true,
          records: [
            {
              type: "attachment",
              events: 0,
              attachment: { sessionId, workstreamId: workstream.id, attachedAt: 1 }
            }
          ]
        })
        const refused = yield* transfer.finish(owner, { transferId, pages: 1 }).pipe(Effect.flip)
        assert.include(refused, { reason: "record_conflict" })
        assert.strictEqual(yield* log.readHead, head)
        assert.deepStrictEqual(
          (yield* store.getWorkstream(existing.workstream.id)).sessions.map(
            (attachment) => attachment.sessionId
          ),
          [sessionId]
        )
      })
    )

    it.effect("reuses a library definition with the same name and content", () =>
      Effect.gen(function* () {
        const { transfer, owner } = yield* setup
        const library = yield* WorkflowStore
        const other = yield* teammate("Teammate", "Desktop")
        const name = "Already saved"
        const { workflow, version } = yield* library.writeVersion(
          managed("existing", other.machineId),
          {
            session: { id: newSessionId(), turn: 1 },
            agent: "Claude",
            definition: workflowDefinition(name, { type: "manual" })
          }
        )
        const id = yield* (yield* IdGenerator).workflowId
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
              version: { ...version, workflowId: id }
            }
          ]
        })
        yield* transfer.finish(owner, { transferId, pages: 1 })
        assert.deepStrictEqual(yield* library.listWorkflows, [workflow])
      })
    )

    it.effect("refuses a new library version stamped with another machine's session", () =>
      Effect.gen(function* () {
        const { transfer, owner, log } = yield* setup
        const library = yield* WorkflowStore
        const other = yield* teammate("Teammate", "Desktop")
        const sessionId = newSessionId()
        const machines = makeSessionMachines(yield* SqlClient.SqlClient)
        yield* machines.claim(sessionId, other.machineId)
        const head = yield* log.readHead
        const id = yield* (yield* IdGenerator).workflowId
        const name = "Imported workflow"
        const definition = yield* readWorkflowDefinition(
          workflowDefinition(name, { type: "manual" })
        )
        yield* transfer.stage(owner, {
          header,
          transferId,
          index: 0,
          complete: true,
          records: [
            {
              type: "workflow",
              enablements: 1,
              workflow: { id, name, latestVersion: 1, createdAt: 1, updatedAt: 1 },
              version: {
                workflowId: id,
                version: 1,
                author: { type: "agent", name: "Claude" },
                session: { id: sessionId, turn: 1 },
                createdAt: 1,
                body: { type: "data", definition }
              }
            }
          ]
        })
        const refused = yield* transfer.finish(owner, { transferId, pages: 1 }).pipe(Effect.flip)
        assert.include(refused, { reason: "record_conflict" })
        assert.strictEqual(yield* log.readHead, head)
        assert.deepStrictEqual(yield* library.listWorkflows, [])
        assert.isTrue(yield* machines.has(other.machineId, sessionId))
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
