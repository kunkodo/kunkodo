import { assert, describe, it } from "@effect/vitest"
import {
  type Attachment,
  type Entry,
  EntryId,
  type Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { coordinatorLog, fakeCoordinator } from "./test/FakeCoordinator.ts"
import { until } from "./test/FakeManager.ts"
import { sessionId } from "./test/Updates.ts"

const workstream: Workstream = {
  id: WorkstreamId.make("01960000-1111-7111-8111-111111111101"),
  title: "Workstream",
  brief: "",
  stage: "backlog",
  links: [],
  createdAt: 1,
  updatedAt: 1
}
const another = {
  ...workstream,
  id: WorkstreamId.make("01960000-1111-7111-8111-111111111102"),
  title: "Another"
}
const attachment: Attachment = { sessionId, workstreamId: workstream.id, attachedAt: 3 }
const decision: Entry = {
  id: EntryId.make("01960000-1111-7111-8111-111111111103"),
  workstreamId: workstream.id,
  author: { type: "agent", name: "Codex" },
  createdAt: 2,
  body: {
    type: "decision",
    choice: "Use the shared fold",
    optionsRejected: "",
    rationale: "One set of rules",
    authority: "own-call",
    needsReview: true,
    supersedes: [],
    links: []
  }
}

describe("workstream client", () => {
  it.effect("keeps log order, resumes every projection, and replaces rows from another log", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "workstream", workstream })
      log.append({ type: "entry", entry: decision })
      log.append({ type: "session_attached", attachment })
      const client = yield* fakeCoordinator(log, {
        WriteEntry: ({ entry }) =>
          Effect.sync(() => {
            const review: Entry = {
              ...decision,
              id: EntryId.make("01960000-1111-7111-8111-111111111104"),
              author: { type: "person", name: "Engineer" },
              body: entry
            }
            return { entry: review, cursor: log.append({ type: "entry", entry: review }) }
          }),
        AttachSession: ({ workstreamId }) =>
          Effect.sync(() => {
            const moved = { ...attachment, workstreamId, attachedAt: 5 }
            return {
              attachment: moved,
              cursor: log.append({
                type: "session_attached",
                attachment: moved,
                movedFrom: workstream.id
              })
            }
          }),
        DetachSession: () =>
          Effect.sync(() => ({
            cursor: log.append({ type: "session_detached", sessionId, workstreamId: another.id })
          }))
      })
      assert.isUndefined(client.membership(sessionId))
      client.start()
      yield* until(() => client.membership(sessionId)?.workstreamId === workstream.id)
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const reviewed = yield* Effect.tryPromise(() =>
        client.reviewDecision({
          decisionId: decision.id,
          workstreamId: workstream.id,
          idempotencyKey: "review",
          verdict: "approve",
          text: ""
        })
      )
      assert.strictEqual(reviewed.confirmation, "confirmed")
      assert.strictEqual(
        client.history(workstream.id).decisions.get(decision.id)?.status,
        "approved"
      )
      const moved = yield* Effect.tryPromise(() =>
        client.attachSession({
          sessionId,
          workstreamId: another.id,
          idempotencyKey: "move"
        })
      )
      assert.strictEqual(moved.confirmation, "confirmed")
      assert.strictEqual(client.membership(sessionId)?.workstreamId, another.id)
      const detached = yield* Effect.tryPromise(() =>
        client.detachSession({ sessionId, idempotencyKey: "detach" })
      )
      assert.strictEqual(detached.confirmation, "confirmed")
      assert.isNull(client.membership(sessionId))

      yield* until(() => client.workstreamState.getSnapshot().position?.last.cursor === 6)
      yield* until(() => client.entryState.getSnapshot().position?.last.cursor === 6)
      const retrying = () =>
        [client.workstreamState, client.entryState, client.attachmentState].every(
          (state) => state.getSnapshot().status === "retrying"
        )
      yield* log.disconnect()
      yield* until(retrying)
      assert.isUndefined(client.membership(sessionId))
      yield* TestClock.adjust(250)
      yield* until(() => log.afters.length === 6)
      assert.deepEqual(log.afters, [0, 0, 0, 6, 6, 6])

      yield* log.disconnect()
      yield* until(retrying)
      log.replace([
        { cursor: 1, timestamp: 1, change: { type: "workstream", workstream: another } }
      ])
      yield* TestClock.adjust(500)
      yield* until(
        () =>
          client.workstreams.has(another.id) &&
          client.attachmentState.getSnapshot().status === "live"
      )
      assert.isFalse(client.workstreams.has(workstream.id))
      assert.isNull(client.membership(sessionId))
      yield* until(() => client.entries.size === 0)
    })
  )

  it.effect(
    "ignores an older reply for the pending edit and reports accepted writes as unconfirmed after loss",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        const older = yield* Deferred.make<{ cursor: number; workstream: Workstream }>()
        const newer = yield* Deferred.make<{ cursor: number; workstream: Workstream }>()
        log.append({ type: "workstream", workstream })
        const sent: string[] = []
        const client = yield* fakeCoordinator(log, {
          UpdateWorkstream: ({ idempotencyKey }) =>
            Effect.gen(function* () {
              sent.push(idempotencyKey)
              return yield* Deferred.await(idempotencyKey === "older" ? older : newer)
            })
        })
        client.start()
        yield* until(() => client.workstreamState.getSnapshot().status === "live")
        const submit = (key: string) =>
          Effect.tryPromise(() =>
            client.updateWorkstream({
              workstreamId: workstream.id,
              title: key,
              idempotencyKey: key
            })
          )
        const first = yield* Effect.forkChild(submit("older"))
        yield* until(() => sent.length === 1)
        const second = yield* Effect.forkChild(submit("newer"))
        yield* until(() => sent.length === 2)
        const changed = { ...workstream, title: "older", updatedAt: 2 }
        const cursor = log.append({ type: "workstream", workstream: changed })
        yield* Deferred.succeed(older, { workstream: changed, cursor })
        assert.strictEqual((yield* Fiber.join(first)).confirmation, "confirmed")
        assert.deepEqual(
          client.pending.getSnapshot().map(({ input }) => input.idempotencyKey),
          ["newer"]
        )

        const latest = { ...workstream, title: "newer", updatedAt: 3 }
        yield* log.disconnect()
        yield* until(() => client.workstreamState.getSnapshot().status === "retrying")
        yield* Deferred.succeed(newer, {
          workstream: latest,
          cursor: log.append({ type: "workstream", workstream: latest })
        })
        assert.strictEqual((yield* Fiber.join(second)).confirmation, "sent-but-unconfirmed")
        assert.deepEqual(client.pending.getSnapshot(), [])
      })
  )
})
