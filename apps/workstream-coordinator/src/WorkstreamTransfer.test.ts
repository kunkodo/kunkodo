import { assert, layer } from "@effect/vitest"
import {
  ChangeLogId,
  type Entry,
  EntryId,
  ProjectId,
  readWorkflowDefinition,
  type SessionId,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { ChangeLog } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { makeSessionMachines } from "./SessionMachines.ts"
import { SqlClient } from "effect/sql"
import { TeamStore } from "./TeamStore.ts"
import { dialects } from "./test/Dialects.ts"
import { managed, newSessionId, storesOn, teammate, workflowDefinition } from "./test/TestStores.ts"
import { TranscriptStore } from "./TranscriptStore.ts"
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
/** A transfer of one page, to be given its records. */
const only = { header, transferId, index: 0, complete: true } as const
const attachmentOf = (sessionId: SessionId) =>
  ({
    type: "attachment",
    events: 0,
    attachment: { sessionId, workstreamId: workstream.id, attachedAt: 1 }
  }) as const
const notice = (title: string) => ({ sessionUpdate: "notice", severity: "info", title }) as const
const solo = (sessionId: SessionId, cursor: number) =>
  ({
    type: "transcript",
    sessionId,
    update: { cursor, timestamp: cursor, update: notice("Imported"), cut: null }
  }) as const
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
            assert.include(refused.failure, { reason: "session_not_on_machine" })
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

    it.effect(
      "refuses a session that the team has in another workstream, or on another machine",
      () =>
        Effect.gen(function* () {
          const { transfer, owner, log } = yield* setup
          const other = yield* teammate("Teammate", "Desktop")
          const store = yield* WorkstreamStore
          const sessionId = newSessionId()
          const theirs = newSessionId()
          const existing = yield* store.createWorkstream(
            { scope: { client: true }, machine: owner.machine, key: "existing" },
            { title: "Existing" }
          )
          yield* store.attachStartedSession(
            managed("attach", owner.machine),
            sessionId,
            existing.workstream.id
          )
          yield* makeSessionMachines(yield* SqlClient.SqlClient).claim(theirs, other.machineId)
          const head = yield* log.readHead
          const refusal = (id: SessionId) =>
            Effect.gen(function* () {
              yield* transfer.stage(owner, { ...only, records: [attachmentOf(id)] })
              const refused = yield* transfer
                .finish(owner, { transferId, pages: 1 })
                .pipe(Effect.flip)
              yield* transfer.cancel(owner, transferId)
              return refused
            })
          assert.include(yield* refusal(sessionId), {
            reason: "session_attached",
            attachedTo: "Existing"
          })
          assert.include(yield* refusal(theirs), { reason: "session_not_on_machine" })
          assert.strictEqual(yield* log.readHead, head)
          assert.deepStrictEqual(
            (yield* store.getWorkstream(existing.workstream.id)).sessions.map(
              (attachment) => attachment.sessionId
            ),
            [sessionId]
          )
        })
    )

    it.effect("takes a session the team had before, and adds only what its transcript lacks", () =>
      Effect.gen(function* () {
        const { transfer, owner } = yield* setup
        const store = yield* WorkstreamStore
        const transcripts = yield* TranscriptStore
        const client = { scope: { client: true }, machine: owner.machine } as const
        const [ahead, behind] = [newSessionId(), newSessionId()]
        const { workstream: earlier } = yield* store.createWorkstream(
          { ...client, key: "earlier" },
          { title: "On the team first" }
        )
        for (const [sessionId, cursors] of [
          [ahead, [1, 2, 3]],
          [behind, [1]]
        ] as const) {
          yield* store.attachSession({ ...client, key: `on ${sessionId}` }, sessionId, earlier.id)
          for (const cursor of cursors) {
            const updateJson = JSON.stringify(notice("The team's"))
            yield* transcripts.upload(owner.machine, Effect.void, {
              sessionId,
              updates: [{ cursor, timestamp: cursor, updateJson, cut: null }]
            })
          }
          yield* store.detachSession({ ...client, key: `off ${sessionId}` }, sessionId)
        }
        // A teammate has the transcript open as it stayed.
        const replayed = yield* Deferred.make<void>()
        const following = yield* transcripts.follow(behind).pipe(
          Stream.tap(() => Deferred.succeed(replayed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild
        )
        yield* Deferred.await(replayed)

        yield* transfer.stage(owner, {
          ...only,
          records: [
            attachmentOf(ahead),
            attachmentOf(behind),
            ...[1, 2].map((cursor) => solo(ahead, cursor)),
            ...[1, 2].map((cursor) => solo(behind, cursor))
          ]
        })
        yield* transfer.finish(owner, { transferId, pages: 1 })

        assert.deepStrictEqual(
          (yield* store.getWorkstream(workstream.id)).sessions.map(({ sessionId }) => sessionId),
          [ahead, behind]
        )
        const titles = (sessionId: SessionId) =>
          Effect.map(transcripts.read({ sessionId, limit: 16 }), ({ updates }) =>
            updates.map(({ update }) =>
              update.sessionUpdate === "notice" ? update.title : undefined
            )
          )
        assert.deepStrictEqual(yield* titles(ahead), Array(3).fill("The team's"))
        assert.deepStrictEqual(yield* titles(behind), ["The team's", "Imported"])
        assert.lengthOf(yield* Fiber.join(following), 2)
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
        assert.include(refused, { reason: "session_not_on_machine" })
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
