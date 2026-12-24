import { assert, layer } from "@effect/vitest"
import { MemberId, WorkflowId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { ChangeLog } from "./ChangeLog.ts"
import { JiraSites } from "./JiraSites.ts"
import { dialects } from "./test/Dialects.ts"
import { managed, newSessionId, storesOn, workflowDefinition } from "./test/TestStores.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { WorkstreamStore } from "./WorkstreamStore.ts"

const missing = WorkflowId.make("01a27717-87aa-7000-8000-00000000ffff")

let keys = 0
const key = () => `workflow-${++keys}`

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true })(name, (it) => {
    it.effect("keeps each save as a new version, in the log with its workflow, and reads any", () =>
      Effect.gen(function* () {
        const store = yield* WorkflowStore
        const log = yield* ChangeLog
        // In no workstream: the library is not a workstream's.
        const session = { id: newSessionId(), turn: 2, unvouchedEvent: true }
        yield* TestClock.adjust(5)
        const saved = key()
        const member = { id: MemberId.make("01a27717-87aa-7000-8003-000000000001"), name: "Grace" }
        const input = {
          session,
          member: Effect.succeed(member),
          agent: "Claude",
          definition: workflowDefinition("Answer comments")
        }
        const first = yield* store.writeVersion(managed(saved), input)
        assert.deepStrictEqual(first.workflow, {
          id: first.workflow.id,
          name: "Answer comments",
          latestVersion: 1,
          createdAt: 5,
          updatedAt: 5
        })
        assert.deepStrictEqual<unknown>(first.version, {
          workflowId: first.workflow.id,
          version: 1,
          author: { type: "agent", name: "Claude" },
          member,
          session,
          createdAt: 5,
          body: { type: "data", definition: input.definition }
        })
        // A retry is the same save.
        assert.deepStrictEqual(yield* store.writeVersion(managed(saved), input), first)

        yield* TestClock.adjust(5)
        const second = yield* store.writeVersion(managed(key()), {
          session: { id: newSessionId(), turn: 1 },
          agent: "Codex",
          versionOf: { workflowId: first.workflow.id, basedOn: 1 },
          // A new version may have a new name, and it is the workflow's then.
          definition: workflowDefinition("Answer every comment", { type: "manual" })
        })
        assert.deepStrictEqual(second.workflow, {
          ...first.workflow,
          name: "Answer every comment",
          latestVersion: 2,
          updatedAt: 10
        })
        assert.deepStrictEqual<unknown>(
          (yield* log.read({ limit: 10 })).map(({ cursor, change }) => ({ cursor, change })),
          [first, second].map(({ cursor, workflow, version }) => ({
            cursor,
            change: { type: "workflow_version", workflow, version }
          }))
        )

        const { id } = first.workflow
        const { workflow } = second
        assert.deepStrictEqual(yield* store.getWorkflow(id), { workflow, version: second.version })
        assert.deepStrictEqual(yield* store.getWorkflow(id, 1), {
          workflow,
          version: first.version
        })
        assert.deepInclude(yield* Effect.flip(store.getWorkflow(id, 3)), {
          _tag: "WorkflowNotFound",
          workflowId: id,
          version: 3
        })
        assert.strictEqual(
          (yield* Effect.flip(store.getWorkflow(missing)))._tag,
          "WorkflowNotFound"
        )
        // By name, whatever its case.
        const other = yield* store.writeVersion(managed(key()), {
          ...input,
          definition: workflowDefinition("a first one")
        })
        assert.deepStrictEqual(yield* store.listWorkflows, [other.workflow, workflow])
      })
    )

    it.effect("refuses a name another has, a version based on an older one, and a checker", () =>
      Effect.gen(function* () {
        const store = yield* WorkflowStore
        const session = { id: newSessionId(), turn: 1 }
        const write = (
          definition: unknown,
          versionOf?: { workflowId: WorkflowId; basedOn: number }
        ) =>
          store.writeVersion(managed(key()), {
            session,
            agent: "Claude",
            definition,
            ...(versionOf === undefined ? {} : { versionOf })
          })
        const one = (yield* write(workflowDefinition("One"))).workflow
        const two = (yield* write(workflowDefinition("Two"))).workflow
        const taken = {
          _tag: "WorkflowNameTaken",
          workflowName: "ONE",
          workflowId: one.id
        } as const
        assert.deepInclude(yield* Effect.flip(write(workflowDefinition("ONE"))), taken)
        assert.deepInclude(
          yield* Effect.flip(write(workflowDefinition("ONE"), { workflowId: two.id, basedOn: 1 })),
          taken
        )
        // Its own name in another case is no clash.
        yield* write(workflowDefinition("ONE"), { workflowId: one.id, basedOn: 1 })
        // Based on version 1, it would drop what version 2 changed.
        assert.deepInclude(
          yield* Effect.flip(write(workflowDefinition("One"), { workflowId: one.id, basedOn: 1 })),
          { _tag: "WorkflowVersionConflict", workflowId: one.id, latestVersion: 2 }
        )
        assert.strictEqual(
          (yield* Effect.flip(
            write(workflowDefinition("Three"), { workflowId: missing, basedOn: 1 })
          ))._tag,
          "WorkflowNotFound"
        )

        const workstreams = yield* WorkstreamStore
        const { workstream } = yield* workstreams.createWorkstream(
          { scope: { client: true }, machine: null, key: key() },
          { title: "W" }
        )
        const checker = newSessionId()
        yield* workstreams.attachStartedSession(managed(key()), checker, workstream.id, "checker")
        const refused = yield* store
          .writeVersion(managed(key()), {
            session: { id: checker, turn: 1 },
            agent: "Claude",
            definition: workflowDefinition("Three")
          })
          .pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "CheckerWriteForbidden", sessionId: checker })
        assert.deepStrictEqual(
          (yield* store.listWorkflows).map((workflow) => [workflow.name, workflow.latestVersion]),
          [
            ["ONE", 2],
            ["Two", 1]
          ]
        )
      })
    )

    it.effect("says what is wrong with a definition, read with the Jira sites it knows", () =>
      Effect.gen(function* () {
        const store = yield* WorkflowStore
        const sites = yield* JiraSites
        const write = store.writeVersion(managed(key()), {
          session: { id: newSessionId(), turn: 1 },
          agent: "Claude",
          definition: {
            ...workflowDefinition("Move it"),
            steps: [
              {
                id: "move",
                type: "write",
                target: { type: "address", url: "https://jira.acme.example/browse/OPS-4" },
                action: { type: "jira_transition", status: "Done" }
              }
            ]
          }
        })
        const error = yield* Effect.flip(write)
        assert.strictEqual(error._tag, "InvalidWorkflowDefinition")
        assert.lengthOf(error._tag === "InvalidWorkflowDefinition" ? error.problems : [], 1)
        assert.deepStrictEqual(yield* store.listWorkflows, [])
        yield* sites.publish(["jira.acme.example"])
        // The key was not used up by the refusal.
        assert.strictEqual((yield* write).workflow.name, "Move it")
      })
    )
  })
}
