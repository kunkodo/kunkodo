import { assert, describe, it } from "@effect/vitest"
import {
  ChangeLogId,
  type Attachment,
  type Entry,
  EventId,
  type EventRecord,
  forgeItemRefOf,
  SubscriptionId,
  type Subscription,
  PersonEntryInput,
  ReviewConflict,
  EntryId,
  IdempotencyKeyReused,
  maxTextLength,
  StoreError,
  type Workstream,
  WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Deferred, Effect, Fiber } from "effect"
import { RpcClientError } from "effect/rpc"
import { Socket } from "effect/socket"
import { TestClock } from "effect/testing"
import { coordinatorLog, fakeCoordinator } from "./test/FakeCoordinator.ts"
import { until } from "./test/FakeManager.ts"
import { decisionFieldIssues, pendingDecisionReviews } from "./DecisionWrites.ts"
import { sessionId } from "./test/Updates.ts"
import { FeedUnavailable } from "./Feed.ts"
import {
  type WorkstreamAction,
  WorkstreamActionFailed,
  withPendingMembership,
  withPendingWorkstream
} from "./WorkstreamClient.ts"
import type { Coordinator } from "./WorkstreamCollections.ts"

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

const identity = (n: number) => ChangeLogId.make(`01960000-1111-7111-8111-22222222220${n}`)
const workstreamChange = (cursor: number, changed: typeof workstream) => ({
  cursor,
  timestamp: cursor,
  change: { type: "workstream", workstream: changed } as const
})
/** A log whose first and last changes are the same whatever the title. */
const historyWith = (title: string) => [
  workstreamChange(1, workstream),
  workstreamChange(2, { ...another, title }),
  workstreamChange(3, { ...workstream, stage: "done", updatedAt: 3 })
]

const person = { type: "person", name: "Engineer" } as const
const item = forgeItemRefOf("https://github.com/example/repo/pull/1")!
const subscription: Subscription = {
  id: SubscriptionId.make("01960000-1111-7111-8111-111111111131"),
  subscriber: { type: "session", sessionId },
  target: { type: "decision", workstreamId: workstream.id, decisionId: decision.id },
  createdBy: person,
  createdAt: 10
}
const disputeEvent: EventRecord = {
  id: EventId.make("01960000-1111-7111-8111-111111111141"),
  subscriptionId: subscription.id,
  subscriber: { type: "session", sessionId },
  createdAt: 11,
  event: {
    type: "decision_disputed",
    workstreamId: workstream.id,
    decisionId: decision.id,
    author: person,
    reason: "Evidence needed"
  },
  delivery: { type: "pending" }
}

/** Until the accepted write's 15-second wait has started on the test clock. */
const awaitingConfirmation = TestClock.testClockWith((clock) =>
  until(() => clock.stateUnsafe().sleeps.some(([deadline]) => deadline === 15_000))
)

describe("workstream client", () => {
  it.effect("keeps log order, resumes every projection, and replaces rows from another log", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "workstream", workstream })
      log.append({ type: "entry", entry: decision })
      log.append({ type: "session_attached", attachment })
      log.append({ type: "subscription", subscription })
      log.append({ type: "event", record: disputeEvent })
      log.append({ type: "forge_item", metadata: { item, title: "First", fetchedAt: 12 } })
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

      const feeds = [
        client.workstreamState,
        client.entryState,
        client.attachmentState,
        client.subscriptionState,
        client.eventState,
        client.forgeItemState,
        client.workflowVersionState,
        client.memberState,
        client.machineState,
        client.invitationState
      ]
      yield* until(() => feeds.every((state) => state.getSnapshot().position?.last.cursor === 9))
      assert.deepInclude(client.events.get(disputeEvent.id), { delivery: { type: "pending" } })
      assert.deepInclude(client.subscriptions.get(subscription.id), { cursor: 4 })
      assert.deepInclude(client.forgeItems.get(item.url), { title: "First", cursor: 6 })
      const retrying = () => feeds.every((state) => state.getSnapshot().status === "retrying")
      yield* log.disconnect()
      yield* until(retrying)
      assert.isUndefined(client.membership(sessionId))
      yield* TestClock.adjust(250)
      yield* until(() => log.afters.length === feeds.length * 2)
      assert.deepEqual(log.afters, [...feeds.map(() => 0), ...feeds.map(() => 9)])
      const merged = log.append({
        type: "forge_item",
        metadata: { item, title: "First", state: "merged", fetchedAt: 13 }
      })
      yield* until(() => client.forgeItems.get(item.url)?.cursor === merged)
      assert.strictEqual(client.forgeItems.size, 1)
      assert.strictEqual(client.forgeItems.get(item.url)?.state, "merged")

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
      yield* until(() => feeds.every((state) => state.getSnapshot().position?.last.cursor === 1))
      assert.strictEqual(client.entries.size, 0)
      assert.strictEqual(client.subscriptions.size, 0)
      assert.strictEqual(client.events.size, 0)
      assert.strictEqual(client.forgeItems.size, 0)
    })
  )

  it.effect("confirms subscriptions and dismissal only through their committed rows", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      const checkId = EntryId.make("01960000-1111-7111-8111-111111111105")
      const stale = {
        ...disputeEvent,
        sourceEntryId: checkId,
        event: {
          type: "decision_stale",
          workstreamId: workstream.id,
          decisionId: decision.id,
          author: decision.author,
          checkId,
          turn: { id: sessionId, turn: 3 },
          reason: "The feature was removed"
        }
      } as const satisfies EventRecord
      const undelivered = {
        ...stale,
        delivery: { type: "undelivered", at: 20, reason: "session_closed" }
      } as const
      log.append({ type: "event", record: undelivered })
      const ended = { ...subscription, ended: { at: 30, reason: "removed" } } as const
      const dismissed = {
        ...undelivered,
        delivery: { type: "dismissed", at: 30, by: person }
      } as const
      const client = yield* fakeCoordinator(log, {
        Subscribe: () => Effect.succeed({ subscription, cursor: 2 }),
        Unsubscribe: () => Effect.succeed({ subscription: ended, cursor: 3 }),
        DismissEvent: () => Effect.succeed({ record: dismissed, cursor: 4 })
      })
      client.start()
      yield* until(
        () =>
          client.eventState.getSnapshot().status === "live" &&
          client.subscriptionState.getSnapshot().status === "live"
      )
      assert.deepStrictEqual(client.eventsForSession(sessionId), [
        { ...undelivered, sessionId, cursor: 1 }
      ])
      assert.deepStrictEqual(client.eventsForDecision(decision.id), [])
      assert.deepStrictEqual(client.staleEventsForDecision(decision.id), [
        { ...undelivered, sessionId, cursor: 1 }
      ])
      const add = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.subscribe({
            sessionId,
            target: { type: "decision", workstreamId: workstream.id, decisionId: decision.id },
            idempotencyKey: "add"
          })
        )
      )
      yield* awaitingConfirmation
      assert.deepEqual(
        client.pending.getSnapshot().map(({ input }) => input.idempotencyKey),
        ["add"]
      )
      assert.isUndefined(client.subscriptions.get(subscription.id))
      log.append({ type: "subscription", subscription })
      assert.strictEqual((yield* Fiber.join(add)).confirmation, "confirmed")

      const remove = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.unsubscribe({ subscriptionId: subscription.id, idempotencyKey: "remove" })
        )
      )
      yield* awaitingConfirmation
      assert.isUndefined(client.subscriptions.get(subscription.id)?.ended)
      log.append({ type: "subscription", subscription: ended })
      assert.strictEqual((yield* Fiber.join(remove)).confirmation, "confirmed")

      const dismiss = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.dismissEvent({ eventId: undelivered.id, idempotencyKey: "dismiss" })
        )
      )
      yield* awaitingConfirmation
      assert.strictEqual(client.events.get(undelivered.id)?.delivery.type, "undelivered")
      log.append({ type: "event", record: dismissed })
      assert.strictEqual((yield* Fiber.join(dismiss)).confirmation, "confirmed")
      assert.strictEqual(client.events.get(undelivered.id)?.delivery.type, "dismissed")
      assert.deepStrictEqual(client.eventsForEntry(checkId), [
        { ...dismissed, sessionId, cursor: 4 }
      ])
      assert.deepStrictEqual(client.pending.getSnapshot(), [])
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
        const latest = { ...workstream, title: "newer", updatedAt: 3 }
        const latestCursor = log.append({ type: "workstream", workstream: latest })
        yield* until(() => client.workstreams.get(workstream.id)?.cursor === latestCursor)
        yield* Deferred.succeed(older, { workstream: changed, cursor })
        assert.strictEqual((yield* Fiber.join(first)).confirmation, "confirmed")
        assert.deepEqual(
          client.pending.getSnapshot().map(({ input }) => input.idempotencyKey),
          ["newer"]
        )

        yield* log.disconnect()
        yield* until(() => client.workstreamState.getSnapshot().status === "retrying")
        yield* Deferred.succeed(newer, {
          workstream: latest,
          cursor: latestCursor
        })
        assert.strictEqual((yield* Fiber.join(second)).confirmation, "sent-but-unconfirmed")
        assert.deepEqual(client.pending.getSnapshot(), [])
      })
  )
  it.effect(
    "does not dispatch before the feed is live and confirms a created workstream through its row",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        const sent: string[] = []
        const client = yield* fakeCoordinator(log, {
          CreateWorkstream: ({ idempotencyKey }) =>
            Effect.sync(() => {
              sent.push(idempotencyKey)
              return { workstream, cursor: log.append({ type: "workstream", workstream }) }
            })
        })
        const create = () =>
          client.createWorkstream({ title: workstream.title, idempotencyKey: "create" })
        const refused = yield* Effect.flip(Effect.tryPromise(create))
        assert.instanceOf(refused.cause, FeedUnavailable)
        assert.isEmpty(sent)
        assert.isEmpty(client.pending.getSnapshot())

        client.start()
        yield* until(() => client.workstreamState.getSnapshot().status === "live")
        const result = yield* Effect.tryPromise(create)
        assert.deepEqual(result, { workstream, cursor: 1, confirmation: "confirmed" })
        assert.deepEqual(sent, ["create"])
        assert.isEmpty(client.pending.getSnapshot())
      })
  )

  it.effect("waits 15 seconds for an accepted write whose row has yet to arrive", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      let received = false
      const client = yield* fakeCoordinator(log, {
        CreateWorkstream: () =>
          Effect.sync(() => {
            received = true
            return { workstream, cursor: 1 }
          })
      })
      client.start()
      yield* until(() => client.workstreamState.getSnapshot().status === "live")
      const action = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.createWorkstream({ title: workstream.title, idempotencyKey: "wait" })
        )
      )
      yield* until(() => received)
      yield* awaitingConfirmation
      yield* TestClock.adjust(14999)
      assert.isUndefined(action.pollUnsafe())
      assert.strictEqual(client.pending.getSnapshot()[0]?.input.idempotencyKey, "wait")
      yield* TestClock.adjust(1)
      assert.strictEqual((yield* Fiber.join(action)).confirmation, "sent-but-unconfirmed")
      assert.isEmpty(client.pending.getSnapshot())
    })
  )

  it.effect(
    "keeps a lost reply's key and confirms its retry after a later edit to the same row",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "workstream", workstream })
        const sent: string[] = []
        const replyLost = new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1006 })
        })
        const edited = { ...workstream, title: "first edit", updatedAt: 2 }
        let acceptedCursor = 0
        // The Coordinator commits the edit once and answers a retry of its key
        // with the same result. The first reply is lost on the way back.
        const client = yield* fakeCoordinator(
          log,
          {
            UpdateWorkstream: ({ idempotencyKey }) =>
              Effect.sync(() => {
                sent.push(idempotencyKey)
                if (acceptedCursor === 0)
                  acceptedCursor = log.append({ type: "workstream", workstream: edited })
                return { workstream: edited, cursor: acceptedCursor }
              })
          },
          undefined,
          (rpc) => ({
            UpdateWorkstream: (input, options) =>
              sent.length === 0
                ? Effect.andThen(rpc.UpdateWorkstream(input, options), Effect.fail(replyLost))
                : rpc.UpdateWorkstream(input, options)
          })
        )
        client.start()
        yield* until(() => client.workstreamState.getSnapshot().status === "live")
        const edit = (idempotencyKey: string) =>
          client.updateWorkstream({
            workstreamId: workstream.id,
            title: edited.title,
            idempotencyKey
          })
        const { cause: error } = yield* Effect.flip(Effect.tryPromise(() => edit("edit-key")))
        assert.instanceOf(error, WorkstreamActionFailed)
        assert.strictEqual(error.outcome, "reply-unconfirmed")
        assert.strictEqual(error.idempotencyKey, "edit-key")
        assert.strictEqual(error.cause, replyLost)
        assert.isEmpty(client.pending.getSnapshot())
        const newer = { ...edited, title: "newer edit", updatedAt: 3 }
        const latest = log.append({ type: "workstream", workstream: newer })
        yield* until(() => client.workstreamState.getSnapshot().position?.last.cursor === latest)
        const retry = yield* Effect.tryPromise(() => edit(error.idempotencyKey))
        assert.strictEqual(retry.confirmation, "confirmed")
        assert.deepEqual(sent, ["edit-key", "edit-key"])
        assert.strictEqual(client.workstreams.get(workstream.id)?.title, "newer edit")
      })
  )

  it.effect("marks a server rejection as definite", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      const rejections = [
        new WorkstreamNotFound({ workstreamId: workstream.id }),
        new IdempotencyKeyReused({ operation: "UpdateWorkstream" }),
        new StoreError({ message: "write rolled back" })
      ] as const
      const client = yield* fakeCoordinator(log, {
        UpdateWorkstream: ({ idempotencyKey }) =>
          Effect.fail(rejections[Number(idempotencyKey)] ?? rejections[0])
      })
      client.start()
      yield* until(() => client.workstreamState.getSnapshot().status === "live")
      for (const [index, rejection] of rejections.entries()) {
        const idempotencyKey = String(index)
        const { cause: error } = yield* Effect.flip(
          Effect.tryPromise(() =>
            client.updateWorkstream({
              workstreamId: workstream.id,
              title: "Edited",
              idempotencyKey
            })
          )
        )
        assert.instanceOf(error, WorkstreamActionFailed)
        assert.strictEqual(error.outcome, "rejected")
        assert.strictEqual(error.idempotencyKey, idempotencyKey)
        assert.strictEqual(error.cause, rejection)
      }
    })
  )

  it.effect("reports invalid entry text before calling the RPC", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "workstream", workstream })
      const called: unknown[] = []
      const client = yield* fakeCoordinator(log, {}, undefined, (rpc) => ({
        WriteEntry: (input, options) => {
          called.push(input)
          return rpc.WriteEntry(input, options)
        }
      }))
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const inputs = [
        { text: "a".repeat(maxTextLength + 1), message: /100000/ },
        { text: "a\u0000", message: /no NUL/ },
        { text: "a\uD800", message: /no unpaired surrogate/ }
      ]
      for (const { text, message } of inputs) {
        const { cause } = yield* Effect.flip(
          Effect.tryPromise(() =>
            client.writeEntry({
              workstreamId: workstream.id,
              entry: { type: "note", text },
              idempotencyKey: "invalid-note"
            })
          )
        )
        assert.instanceOf(cause, WorkstreamActionFailed)
        assert.strictEqual(cause.outcome, "invalid")
        assert.instanceOf(cause.cause, Error)
        assert.match(cause.cause.message, message)
      }
      assert.isEmpty(called)
      assert.isEmpty(client.pending.getSnapshot())
    })
  )

  it.effect("confirms a detach that is followed by an attachment before the reply", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "session_attached", attachment })
      const reply = yield* Deferred.make<{ cursor: number }>()
      const client = yield* fakeCoordinator(log, { DetachSession: () => Deferred.await(reply) })
      client.start()
      yield* until(() => client.attachmentState.getSnapshot().status === "live")
      const action = yield* Effect.forkChild(
        Effect.tryPromise(() => client.detachSession({ sessionId, idempotencyKey: "detach" }))
      )
      yield* until(() => client.pending.getSnapshot().length === 1)
      const cursor = log.append({
        type: "session_detached",
        sessionId,
        workstreamId: workstream.id
      })
      const reattached = { ...attachment, workstreamId: another.id }
      const latest = log.append({ type: "session_attached", attachment: reattached })
      yield* until(() => client.attachmentState.getSnapshot().position?.last.cursor === latest)
      yield* Deferred.succeed(reply, { cursor })
      assert.strictEqual((yield* Fiber.join(action)).confirmation, "confirmed")
      assert.deepEqual(client.membership(sessionId), reattached)
    })
  )

  it.effect(
    "distinguishes an unconfirmed start on a live feed from a feed that has yet to catch up",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "workstream", workstream })
        const client = yield* fakeCoordinator(log)
        const created = {
          id: sessionId,
          workstream: { type: "attached", workstreamId: workstream.id, cursor: 3 }
        } as const
        const failed = { id: sessionId, workstream: { type: "failed", reason: "token" } } as const
        const unconfirmed = {
          id: sessionId,
          workstream: { type: "failed", reason: "unconfirmed" }
        } as const
        assert.isUndefined(client.membershipAfterCreate(failed))
        assert.isUndefined(client.membershipAfterCreate(unconfirmed))
        client.start()
        yield* until(() => client.attachmentState.getSnapshot().status === "live")
        assert.isNull(client.membershipAfterCreate(failed))
        assert.isNull(client.membershipAfterCreate({ id: sessionId }))
        assert.isUndefined(client.membershipAfterCreate(created))
        assert.strictEqual(client.membershipAfterCreate(unconfirmed), "start-unconfirmed")
        assert.isUndefined(
          client.membershipAfterCreate({
            id: sessionId,
            workstream: { type: "unknown", raw: { type: "queued" } }
          })
        )
        log.append({ type: "session_attached", attachment })
        yield* until(() => client.attachmentState.getSnapshot().position?.last.cursor === 2)
        assert.isUndefined(client.membershipAfterCreate(created))
        assert.deepEqual(client.membershipAfterCreate(unconfirmed), attachment)

        const moved = { ...attachment, workstreamId: another.id }
        log.append({ type: "session_attached", attachment: moved })
        yield* until(() => client.attachmentState.getSnapshot().position?.last.cursor === 3)
        assert.deepEqual(client.membershipAfterCreate(created), moved)
        log.append({ type: "session_detached", sessionId, workstreamId: another.id })
        yield* until(() => client.attachmentState.getSnapshot().position?.last.cursor === 4)
        assert.isNull(client.membershipAfterCreate(created))
        assert.isNull(client.membershipAfterCreate(unconfirmed))
      })
  )

  it.effect("resumes a new sync run from its committed checkpoint only on the same log", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "workstream", workstream })
      // TanStack keeps the rows and metadata a sync run committed for the
      // next run, as the desktop's SQLite store does across restarts.
      const client = yield* fakeCoordinator(log, {}, (options) => options)
      yield* Effect.tryPromise(() => client.workstreams.preload())
      log.append({ type: "workstream", workstream: another })
      yield* until(() => client.workstreams.has(another.id))
      yield* Effect.tryPromise(() => client.workstreams.reload())
      yield* until(() => client.workstreamState.getSnapshot().status === "live")
      assert.deepEqual(log.afters, [0, 2])
      assert.sameMembers([...client.workstreams.keys()], [workstream.id, another.id])

      // Same length, another last change: the checkpoint no longer matches.
      const renamed = { ...another, title: "Renamed", updatedAt: 2 }
      log.replace([
        { cursor: 1, timestamp: 1, change: { type: "workstream", workstream } },
        { cursor: 2, timestamp: 2, change: { type: "workstream", workstream: renamed } }
      ])
      yield* Effect.tryPromise(() => client.workstreams.reload())
      yield* until(() => client.workstreamState.getSnapshot().status === "live")
      assert.deepEqual(log.afters, [0, 2, 0])
      assert.strictEqual(client.workstreams.get(another.id)?.title, "Renamed")
    })
  )

  it.effect("rebuilds from a log of another identity, though both ends are the same", () =>
    Effect.gen(function* () {
      const log = coordinatorLog(identity(1))
      log.replace(historyWith("The first log's"))
      const client = yield* fakeCoordinator(log, {}, (options) => options)
      const titleOnceLive = Effect.gen(function* () {
        yield* until(() => client.workstreamState.getSnapshot().status === "live")
        return client.workstreams.get(another.id)?.title
      })
      yield* Effect.tryPromise(() => client.workstreams.preload())
      assert.strictEqual(yield* titleOnceLive, "The first log's")
      // From what was cached, as after the app started again.
      log.replace(historyWith("The second's"), identity(2))
      yield* Effect.tryPromise(() => client.workstreams.reload())
      assert.strictEqual(yield* titleOnceLive, "The second's")
      // And from what is held, on a connection made again.
      yield* log.disconnect()
      yield* until(() => client.workstreamState.getSnapshot().status === "retrying")
      log.replace(historyWith("The third's"), identity(3))
      yield* TestClock.adjust(250)
      assert.strictEqual(yield* titleOnceLive, "The third's")
      assert.deepEqual(log.afters, [0, 0, 0])
      // The same one goes on from where it was.
      yield* log.disconnect()
      yield* until(() => client.workstreamState.getSnapshot().status === "retrying")
      yield* TestClock.adjust(250)
      yield* titleOnceLive
      assert.deepEqual(log.afters, [0, 0, 0, 3])
    })
  )

  it.effect(
    "rebuilds from a longer divergent log that shares the first change and overlaps the applied cursor",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        const root = { type: "workstream", workstream } as const
        log.append(root)
        log.append({ type: "workstream", workstream: another })
        const client = yield* fakeCoordinator(log)
        client.workstreams.startSyncImmediate()
        yield* until(() => client.workstreamState.getSnapshot().position?.last.cursor === 2)
        yield* log.disconnect()
        yield* until(() => client.workstreamState.getSnapshot().status === "retrying")
        const edited = { ...workstream, title: "Different history", updatedAt: 2 }
        const latest = { ...edited, stage: "done" as const, updatedAt: 3 }
        log.replace([
          { cursor: 1, timestamp: 1, change: root },
          { cursor: 2, timestamp: 2, change: { type: "workstream", workstream: edited } },
          { cursor: 3, timestamp: 3, change: { type: "workstream", workstream: latest } }
        ])
        yield* TestClock.adjust(250)
        yield* until(() => client.workstreamState.getSnapshot().position?.last.cursor === 3)
        assert.deepEqual(log.afters, [0, 0])
        assert.isFalse(client.workstreams.has(another.id))
        assert.deepEqual(client.workstreams.base.get(workstream.id), { ...latest, cursor: 3 })
      })
  )

  it("applies pending fields and membership only to their target without changing the committed rows", () => {
    const row = { ...workstream, cursor: 2 }
    const unrelated: WorkstreamAction = {
      type: "edit",
      input: { workstreamId: another.id, title: "Other", idempotencyKey: "unrelated" }
    }
    const edit: WorkstreamAction = {
      type: "edit",
      input: {
        workstreamId: workstream.id,
        title: "Pending",
        stage: "done",
        idempotencyKey: "edit"
      }
    }
    assert.strictEqual(withPendingWorkstream(row, [unrelated]), row)
    assert.deepEqual(withPendingWorkstream(row, [unrelated, edit]), {
      ...row,
      title: "Pending",
      stage: "done"
    })
    assert.strictEqual(row.title, workstream.title)
    assert.strictEqual(withPendingMembership(sessionId, attachment, [edit]), workstream.id)
    assert.strictEqual(withPendingMembership(sessionId, null, []), null)
    assert.strictEqual(withPendingMembership(sessionId, undefined, []), undefined)
    assert.strictEqual(
      withPendingMembership(sessionId, attachment, [
        {
          type: "attach",
          input: { sessionId, workstreamId: another.id, idempotencyKey: "move" }
        }
      ]),
      another.id
    )
    assert.strictEqual(
      withPendingMembership(sessionId, attachment, [
        {
          type: "detach",
          input: { sessionId, idempotencyKey: "detach" }
        }
      ]),
      null
    )
    assert.strictEqual(attachment.workstreamId, workstream.id)
  })
})

describe("decision writes", () => {
  const second = { ...decision, id: EntryId.make("01960000-1111-7111-8111-111111111110") }
  const receiptId = EntryId.make("01960000-1111-7111-8111-111111111111")

  it.effect(
    "shares one pending approval and retries its exact targets and text after a lost reply",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "entry", entry: decision })
        log.append({ type: "entry", entry: second })
        const received = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const payloads: PersonEntryInput[] = []
        let committed: { entry: Entry; cursor: number } | undefined
        const lost = new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1006 })
        })
        const client = yield* fakeCoordinator(
          log,
          {
            WriteEntry: ({ entry }) =>
              Effect.gen(function* () {
                payloads.push(entry)
                yield* Deferred.succeed(received, undefined)
                yield* Deferred.await(reply)
                const row = { ...decision, id: receiptId, author: person, body: entry }
                return (committed ??= {
                  entry: row,
                  cursor: log.append({ type: "entry", entry: row })
                })
              })
          },
          undefined,
          (rpc) => ({
            WriteEntry: (input, options) =>
              committed === undefined
                ? Effect.andThen(rpc.WriteEntry(input, options), Effect.fail(lost))
                : rpc.WriteEntry(input, options)
          })
        )
        client.start()
        yield* until(() => client.entryState.getSnapshot().status === "live")
        const targets: [EntryId, EntryId] = [decision.id, second.id]
        const input = {
          workstreamId: workstream.id,
          idempotencyKey: "approve-both",
          targets,
          verdict: "approve" as const,
          text: "Both make sense"
        }
        const submit = Effect.tryPromise(() => client.reviewDecisions(input))
        const pending = yield* Effect.forkChild(submit)
        yield* Deferred.await(received)
        const state = pendingDecisionReviews(client.decisionWrites.getSnapshot())
        assert.deepStrictEqual([...state.keys()], [decision.id, second.id])
        assert.strictEqual(state.get(decision.id)?.[0], state.get(second.id)?.[0])
        targets.reverse()
        yield* Deferred.succeed(reply, undefined)
        const lostReply = yield* Fiber.join(pending)
        assert.strictEqual(lostReply.confirmation, "sent-but-unconfirmed")
        assert.isUndefined(lostReply.entry)
        assert.strictEqual(client.decisionWrites.getSnapshot()[0]?.status, "sent-but-unconfirmed")
        assert.deepStrictEqual(
          [...pendingDecisionReviews(client.decisionWrites.getSnapshot()).keys()],
          [decision.id, second.id]
        )
        assert.deepStrictEqual(payloads, [
          {
            type: "review",
            verdict: "approve",
            targets: [decision.id, second.id],
            text: "Both make sense"
          }
        ])
        const retried = yield* Effect.tryPromise(() =>
          client.retryDecisionWrite(input.idempotencyKey)!
        )
        assert.strictEqual(retried.confirmation, "confirmed")
        assert.deepStrictEqual(payloads, [payloads[0], payloads[0]])
        assert.strictEqual(client.entries.size, 3)
        assert.strictEqual(pendingDecisionReviews(client.decisionWrites.getSnapshot()).size, 0)
        assert.deepStrictEqual([...client.events.values()], [])
      })
  )

  for (const replyAfterReconnect of [false, true]) {
    it.effect(
      `recovers a lost approval receipt ${replyAfterReconnect ? "after the feed is already live" : "when the feed returns"}`,
      () =>
        Effect.gen(function* () {
          const log = coordinatorLog()
          log.append({ type: "entry", entry: decision })
          log.append({ type: "entry", entry: second })
          const lost = new RpcClientError.RpcClientError({
            reason: new Socket.SocketCloseError({ code: 1006 })
          })
          const releaseReply = yield* Deferred.make<void>()
          const requests: Parameters<Coordinator["WriteEntry"]>[0][] = []
          const receipts = new Map<string, { entry: Entry; cursor: number }>()
          const client = yield* fakeCoordinator(
            log,
            {
              WriteEntry: (input) =>
                Effect.sync(() => {
                  requests.push(input)
                  const previous = receipts.get(input.idempotencyKey)
                  if (previous) return previous
                  const entry = {
                    ...decision,
                    id:
                      input.idempotencyKey === "approve"
                        ? receiptId
                        : EntryId.make("01960000-1111-7111-8111-111111111112"),
                    author: person,
                    body: input.entry
                  }
                  const answer = { entry, cursor: log.append({ type: "entry", entry }) }
                  receipts.set(input.idempotencyKey, answer)
                  return answer
                })
            },
            undefined,
            (rpc) => ({
              WriteEntry: (input, options) =>
                input.idempotencyKey === "approve" && !receipts.has("approve")
                  ? rpc
                      .WriteEntry(input, options)
                      .pipe(
                        Effect.andThen(Deferred.await(releaseReply)),
                        Effect.andThen(Effect.fail(lost))
                      )
                  : rpc.WriteEntry(input, options)
            })
          )
          client.start()
          yield* until(() => client.entryState.getSnapshot().status === "live")
          const approval = yield* Effect.forkChild(
            Effect.tryPromise(() =>
              client.reviewDecisions({
                workstreamId: workstream.id,
                idempotencyKey: "approve",
                verdict: "approve",
                targets: [decision.id, second.id],
                text: "Both reviewed"
              })
            )
          )
          yield* until(
            () => client.history(workstream.id).decisions.get(decision.id)?.status === "approved"
          )
          if (!replyAfterReconnect) {
            yield* Deferred.succeed(releaseReply, undefined)
            assert.strictEqual((yield* Fiber.join(approval)).confirmation, "sent-but-unconfirmed")
          }
          const dispute = yield* Effect.tryPromise(() =>
            client.reviewDecision({
              workstreamId: workstream.id,
              idempotencyKey: "dispute",
              verdict: "dispute",
              decisionId: decision.id
            })
          )
          assert.strictEqual(dispute.confirmation, "confirmed")
          assert.strictEqual(
            client.history(workstream.id).decisions.get(decision.id)?.status,
            "disputed"
          )
          assert.strictEqual(pendingDecisionReviews(client.decisionWrites.getSnapshot()).size, 2)
          yield* log.disconnect()
          yield* until(() => client.entryState.getSnapshot().status === "retrying")
          yield* TestClock.adjust(250)
          yield* until(() => client.entryState.getSnapshot().status === "live")
          if (replyAfterReconnect) {
            yield* Deferred.succeed(releaseReply, undefined)
            assert.strictEqual((yield* Fiber.join(approval)).confirmation, "sent-but-unconfirmed")
          }
          yield* until(() => client.decisionWrites.getSnapshot()[0]?.status === "confirmed")
          assert.deepStrictEqual(
            requests.map(({ idempotencyKey }) => idempotencyKey),
            ["approve", "dispute", "approve"]
          )
          assert.deepStrictEqual(requests[2], requests[0])
          assert.strictEqual(client.entries.size, 4)
          assert.strictEqual(pendingDecisionReviews(client.decisionWrites.getSnapshot()).size, 0)
        })
    )
  }

  it.effect("marks a refused receipt-less retry as failed and lets the engineer dismiss it", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "entry", entry: decision })
      const refusal = new WorkstreamNotFound({ workstreamId: workstream.id })
      let attempts = 0
      const client = yield* fakeCoordinator(
        log,
        {
          WriteEntry: () => Effect.fail(refusal)
        },
        undefined,
        (rpc) => ({
          WriteEntry: (input, options) =>
            ++attempts === 1
              ? Effect.fail(
                  new RpcClientError.RpcClientError({
                    reason: new Socket.SocketCloseError({ code: 1006 })
                  })
                )
              : rpc.WriteEntry(input, options)
        })
      )
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const result = yield* Effect.tryPromise(() =>
        client.reviewDecisions({
          workstreamId: workstream.id,
          idempotencyKey: "refused",
          verdict: "approve",
          targets: [decision.id]
        })
      )
      assert.strictEqual(result.confirmation, "sent-but-unconfirmed")
      client.dismissDecisionWrite("refused")
      assert.strictEqual(client.decisionWrites.getSnapshot()[0]?.status, "sent-but-unconfirmed")
      const { cause } = yield* Effect.flip(
        Effect.tryPromise(() => client.retryDecisionWrite("refused")!)
      )
      assert.deepInclude(cause, { outcome: "rejected", cause: refusal })
      assert.strictEqual(client.decisionWrites.getSnapshot()[0]?.status, "failed")
      assert.strictEqual(pendingDecisionReviews(client.decisionWrites.getSnapshot()).size, 0)
      client.dismissDecisionWrite("refused")
      assert.isEmpty(client.decisionWrites.getSnapshot())
      assert.isUndefined(client.retryDecisionWrite("refused"))
    })
  )

  it.effect("keeps a receipt-less write unconfirmed when its recovery meets a store error", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "entry", entry: decision })
      let attempts = 0
      const client = yield* fakeCoordinator(
        log,
        { WriteEntry: () => Effect.fail(new StoreError({ message: "database is locked" })) },
        undefined,
        (rpc) => ({
          WriteEntry: (input, options) =>
            ++attempts === 1
              ? Effect.fail(
                  new RpcClientError.RpcClientError({
                    reason: new Socket.SocketCloseError({ code: 1006 })
                  })
                )
              : rpc.WriteEntry(input, options)
        })
      )
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const result = yield* Effect.tryPromise(() =>
        client.reviewDecisions({
          workstreamId: workstream.id,
          idempotencyKey: "locked",
          verdict: "approve",
          targets: [decision.id]
        })
      )
      assert.strictEqual(result.confirmation, "sent-but-unconfirmed")
      const retried = yield* Effect.tryPromise(() => client.retryDecisionWrite("locked")!)
      assert.strictEqual(retried.confirmation, "sent-but-unconfirmed")
      assert.strictEqual(attempts, 2)
      const [state] = client.decisionWrites.getSnapshot()
      assert.strictEqual(state?.status, "sent-but-unconfirmed")
      // Not failed: the first attempt may have been written, so it cannot be dismissed.
      client.dismissDecisionWrite("locked")
      assert.strictEqual(client.decisionWrites.getSnapshot().length, 1)
      assert.strictEqual(pendingDecisionReviews(client.decisionWrites.getSnapshot()).size, 1)
    })
  )

  it.effect("keeps a write with a receipt unconfirmed when its retry is refused", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "entry", entry: decision })
      const refusal = new WorkstreamNotFound({ workstreamId: workstream.id })
      let attempts = 0
      const client = yield* fakeCoordinator(log, {
        WriteEntry: ({ entry: body }) =>
          ++attempts === 1
            ? // Answered with a row the feed has yet to show.
              Effect.succeed({
                entry: { ...decision, id: receiptId, author: person, body },
                cursor: 9
              })
            : Effect.fail(refusal)
      })
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const pending = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.reviewDecisions({
            workstreamId: workstream.id,
            idempotencyKey: "receipt",
            verdict: "approve",
            targets: [decision.id]
          })
        )
      )
      yield* awaitingConfirmation
      yield* TestClock.adjust("15 seconds")
      const first = yield* Fiber.join(pending)
      assert.strictEqual(first.confirmation, "sent-but-unconfirmed")
      assert.strictEqual(first.entry?.id, receiptId)
      const retried = yield* Effect.tryPromise(() => client.retryDecisionWrite("receipt")!)
      assert.strictEqual(attempts, 2)
      assert.strictEqual(retried.confirmation, "sent-but-unconfirmed")
      assert.strictEqual(retried.entry?.id, receiptId)
      const [state] = client.decisionWrites.getSnapshot()
      assert.strictEqual(state?.status, "sent-but-unconfirmed")
      if (state?.status !== "sent-but-unconfirmed") return
      assert.strictEqual(state.answer?.entry.id, receiptId)
    })
  )

  it.effect("refuses a key reused for another workstream without sending it", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "entry", entry: decision })
      const received: string[] = []
      const client = yield* fakeCoordinator(log, {
        WriteEntry: ({ idempotencyKey, entry: body }) =>
          Effect.sync(() => {
            received.push(idempotencyKey)
            const entry = { ...decision, id: receiptId, author: person, body }
            return { entry, cursor: log.append({ type: "entry", entry }) }
          })
      })
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const input = {
        workstreamId: workstream.id,
        idempotencyKey: "same-key",
        verdict: "approve",
        targets: [decision.id]
      } as const
      assert.strictEqual(
        (yield* Effect.tryPromise(() => client.reviewDecisions(input))).confirmation,
        "confirmed"
      )
      const { cause } = yield* Effect.flip(
        Effect.tryPromise(() => client.reviewDecisions({ ...input, workstreamId: another.id }))
      )
      assert.deepInclude(cause, {
        outcome: "rejected",
        cause: new IdempotencyKeyReused({ operation: "WriteEntry" })
      })
      assert.deepStrictEqual(received, ["same-key"])
    })
  )

  /**
   * A Coordinator that writes reviews as the store does: a key already used
   * answers with its receipt first, and a review is refused once a person's
   * review of one of its targets is in the log after its `seenThrough`.
   */
  const reviewingCoordinator = (
    log: ReturnType<typeof coordinatorLog>,
    requests: Array<Parameters<Coordinator["WriteEntry"]>[0]>
  ) => {
    const answers = new Map<string, { entry: Entry; cursor: number }>()
    const reviews: Array<{ entry: Entry; cursor: number }> = []
    let ids = 0
    const append = (entry: Entry) => {
      const cursor = log.append({ type: "entry", entry })
      if (entry.body.type === "review") reviews.push({ entry, cursor })
      return { entry, cursor }
    }
    const handler = (
      input: Parameters<Coordinator["WriteEntry"]>[0]
    ): Effect.Effect<{ entry: Entry; cursor: number }, ReviewConflict> =>
      Effect.suspend(() => {
        requests.push(input)
        const earlier = answers.get(input.idempotencyKey)
        if (earlier) return Effect.succeed(earlier)
        const body = input.entry
        if (body.type === "review" && input.seenThrough !== undefined) {
          const after = input.seenThrough
          const overtaken = body.targets.filter((id) =>
            reviews.some(
              ({ entry, cursor }) =>
                cursor > after &&
                entry.author.type === "person" &&
                entry.body.type === "review" &&
                entry.body.targets.includes(id)
            )
          )
          if (overtaken.length > 0)
            return Effect.fail(new ReviewConflict({ decisionIds: overtaken }))
        }
        const entry = {
          ...decision,
          id: EntryId.make(
            `01960000-1111-7111-8111-${(0x200 + ++ids).toString(16).padStart(12, "0")}`
          ),
          author: person,
          body
        }
        const answer = append(entry)
        answers.set(input.idempotencyKey, answer)
        return Effect.succeed(answer)
      })
    return { handler, append }
  }

  it.effect(
    "recovery after another client's identical approval and then dispute is refused and writes nothing",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "entry", entry: decision })
        const requests: Array<Parameters<Coordinator["WriteEntry"]>[0]> = []
        const coordinator = reviewingCoordinator(log, requests)
        let reachable = false
        const client = yield* fakeCoordinator(
          log,
          { WriteEntry: coordinator.handler },
          undefined,
          (rpc) => ({
            // The first request is lost before it reaches the Coordinator.
            WriteEntry: (input, options) =>
              reachable
                ? rpc.WriteEntry(input, options)
                : Effect.fail(
                    new RpcClientError.RpcClientError({
                      reason: new Socket.SocketCloseError({ code: 1006 })
                    })
                  )
          })
        )
        client.start()
        yield* until(() => client.entryState.getSnapshot().status === "live")
        const approval = {
          workstreamId: workstream.id,
          idempotencyKey: "approve",
          verdict: "approve",
          targets: [decision.id]
        } as const
        assert.strictEqual(
          (yield* Effect.tryPromise(() => client.reviewDecisions(approval))).confirmation,
          "sent-but-unconfirmed"
        )
        reachable = true
        // Another client approves it, identically, and then disputes it.
        const other = (id: string, verdict: "approve" | "dispute") =>
          coordinator.append({
            ...decision,
            id: EntryId.make(id),
            author: person,
            body: { type: "review", verdict, targets: [decision.id], text: "" }
          })
        other("01960000-1111-7111-8111-111111111130", "approve")
        const { entry: dispute } = other("01960000-1111-7111-8111-111111111131", "dispute")
        yield* until(() => client.entries.has(dispute.id))
        // The feed drops and returns: recovery sends the same write, refused.
        yield* log.disconnect()
        yield* until(() => client.entryState.getSnapshot().status === "retrying")
        yield* TestClock.adjust(250)
        yield* until(() => client.decisionWrites.getSnapshot()[0]?.status === "failed")
        const [state] = client.decisionWrites.getSnapshot()
        if (state?.status !== "failed") return
        assert.deepInclude(state.cause, {
          outcome: "rejected",
          cause: new ReviewConflict({ decisionIds: [decision.id] })
        })
        assert.deepStrictEqual(
          requests.map(({ idempotencyKey, seenThrough }) => [idempotencyKey, seenThrough]),
          [["approve", 1]]
        )
        assert.strictEqual(client.entries.size, 3)
        assert.strictEqual(
          client.history(workstream.id).decisions.get(decision.id)?.status,
          "disputed"
        )
        client.dismissDecisionWrite("approve")
        assert.deepStrictEqual(client.decisionWrites.getSnapshot(), [])
      })
  )

  it.effect(
    "a retry of a review already written answers with its receipt, whatever came since",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "entry", entry: decision })
        const requests: Array<Parameters<Coordinator["WriteEntry"]>[0]> = []
        const coordinator = reviewingCoordinator(log, requests)
        let lost = true
        const client = yield* fakeCoordinator(
          log,
          { WriteEntry: coordinator.handler },
          undefined,
          (rpc) => ({
            // Written, and the reply lost.
            WriteEntry: (input, options) =>
              Effect.flatMap(rpc.WriteEntry(input, options), (answer) =>
                lost
                  ? Effect.fail(
                      new RpcClientError.RpcClientError({
                        reason: new Socket.SocketCloseError({ code: 1006 })
                      })
                    )
                  : Effect.succeed(answer)
              )
          })
        )
        client.start()
        yield* until(() => client.entryState.getSnapshot().status === "live")
        yield* Effect.tryPromise(() =>
          client.reviewDecisions({
            workstreamId: workstream.id,
            idempotencyKey: "own",
            verdict: "approve",
            targets: [decision.id]
          })
        )
        lost = false
        const { entry: dispute } = coordinator.append({
          ...decision,
          id: EntryId.make("01960000-1111-7111-8111-111111111132"),
          author: person,
          body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" }
        })
        yield* until(() => client.entries.has(dispute.id))
        const retried = yield* Effect.tryPromise(() => client.retryDecisionWrite("own")!)
        assert.strictEqual(retried.confirmation, "confirmed")
        assert.strictEqual(requests.length, 2)
        assert.strictEqual(client.entries.size, 3)
      })
  )

  it.effect("keeps overlapping batch and single reviews independent and guards each key", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "entry", entry: decision })
      log.append({ type: "entry", entry: second })
      const releaseBatch = yield* Deferred.make<void>()
      const releaseSingle = yield* Deferred.make<void>()
      const received: string[] = []
      const client = yield* fakeCoordinator(log, {
        WriteEntry: ({ idempotencyKey, entry: body }) =>
          Effect.gen(function* () {
            received.push(idempotencyKey)
            const batch = idempotencyKey === "batch"
            yield* Deferred.await(batch ? releaseBatch : releaseSingle)
            const entry = {
              ...decision,
              id: batch ? receiptId : EntryId.make("01960000-1111-7111-8111-111111111112"),
              author: person,
              body
            }
            return { entry, cursor: log.append({ type: "entry", entry }) }
          })
      })
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const batchInput = {
        workstreamId: workstream.id,
        idempotencyKey: "batch",
        verdict: "approve",
        targets: [decision.id, second.id],
        tellAgent: false
      } as const
      const batch = yield* Effect.forkChild(
        Effect.tryPromise(() => client.reviewDecisions(batchInput))
      )
      yield* until(() => received.length === 1)
      const single = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.reviewDecision({
            workstreamId: workstream.id,
            idempotencyKey: "single",
            verdict: "dispute",
            decisionId: decision.id
          })
        )
      )
      yield* until(() => received.length === 2)
      const pendingKeys = (id: EntryId) =>
        pendingDecisionReviews(client.decisionWrites.getSnapshot())
          .get(id)
          ?.map(({ input }) => input.idempotencyKey)
      assert.deepStrictEqual(pendingKeys(decision.id), ["batch", "single"])
      assert.deepStrictEqual(pendingKeys(second.id), ["batch"])
      yield* Deferred.succeed(releaseSingle, undefined)
      assert.strictEqual((yield* Fiber.join(single)).confirmation, "confirmed")
      assert.deepStrictEqual(pendingKeys(decision.id), ["batch"])
      assert.deepStrictEqual(pendingKeys(second.id), ["batch"])
      yield* Deferred.succeed(releaseBatch, undefined)
      assert.strictEqual((yield* Fiber.join(batch)).confirmation, "confirmed")
      assert.isUndefined(pendingKeys(decision.id))
      assert.isUndefined(pendingKeys(second.id))
      for (const change of [{ text: "Different comment" }, { tellAgent: true }]) {
        const { cause } = yield* Effect.flip(
          Effect.tryPromise(() => client.reviewDecisions({ ...batchInput, ...change }))
        )
        assert.deepInclude(cause, {
          outcome: "rejected",
          cause: new IdempotencyKeyReused({ operation: "WriteEntry" })
        })
      }
      assert.deepStrictEqual(received, ["batch", "single"])
    })
  )

  it.effect(
    "validates decision form fields and writes a supersede without hidden source trust",
    () =>
      Effect.gen(function* () {
        const log = coordinatorLog()
        log.append({ type: "entry", entry: decision })
        const client = yield* fakeCoordinator(log, {
          WriteEntry: ({ entry: body }) =>
            Effect.sync(() => {
              const entry = { ...decision, id: receiptId, author: person, body }
              return { entry, cursor: log.append({ type: "entry", entry }) }
            })
        })
        client.start()
        yield* until(() => client.entryState.getSnapshot().status === "live")
        const input = {
          workstreamId: workstream.id,
          authority: "own-call" as const,
          sourceTrust: "A previously edited field",
          supersedes: [decision.id],
          tellAgent: false
        }
        const { cause: invalid } = yield* Effect.flip(
          Effect.tryPromise(() =>
            client.writeDecision({
              ...input,
              idempotencyKey: "invalid",
              choice: "",
              rationale: "",
              links: [{ kind: "url", target: "" }]
            })
          )
        )
        assert.instanceOf(invalid, WorkstreamActionFailed)
        if (!(invalid instanceof WorkstreamActionFailed)) return
        assert.strictEqual(invalid.outcome, "invalid")
        const paths = decisionFieldIssues(invalid.cause).map(({ path }) => path)
        assert.deepStrictEqual(paths, [["choice"], ["rationale"], ["links", 0, "target"]])
        assert.strictEqual(client.entries.size, 1)
        const result = yield* Effect.tryPromise(() =>
          client.writeDecision({
            ...input,
            idempotencyKey: "supersede",
            choice: "Do something else",
            rationale: "It fits"
          })
        )
        assert.strictEqual(result.confirmation, "confirmed")
        assert.deepStrictEqual(result.entry?.body, {
          type: "decision",
          choice: "Do something else",
          rationale: "It fits",
          authority: "own-call",
          needsReview: false,
          supersedes: [decision.id],
          optionsRejected: "",
          links: []
        })
        assert.strictEqual(
          client.history(workstream.id).decisions.get(decision.id)?.status,
          "superseded"
        )
        assert.deepStrictEqual([...client.events.values()], [])
      })
  )

  it.effect("sends tellAgent on disputes and supersedes and reads delivery after reopening", () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      log.append({ type: "entry", entry: decision })
      const received = yield* Deferred.make<{ entry: Entry; cursor: number }>()
      let written = 0
      const requests: Parameters<Coordinator["WriteEntry"]>[0][] = []
      const client = yield* fakeCoordinator(log, {
        WriteEntry: (input) =>
          Effect.gen(function* () {
            requests.push(input)
            const entry: Entry = {
              ...decision,
              id: written++ === 0 ? receiptId : second.id,
              author: person,
              body: input.entry
            }
            const cursor = log.append({ type: "entry", entry })
            if (written === 1) yield* Deferred.succeed(received, { entry, cursor: cursor + 1 })
            return { entry, cursor: written === 1 ? cursor + 1 : cursor }
          })
      })
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      const waiting = yield* Effect.forkChild(
        Effect.tryPromise(() =>
          client.reviewDecisions({
            workstreamId: workstream.id,
            idempotencyKey: "tell",
            verdict: "dispute",
            targets: [decision.id],
            tellAgent: true,
            text: "Evidence needed"
          })
        )
      )
      const answer = yield* Deferred.await(received)
      yield* awaitingConfirmation
      yield* until(() => client.entries.has(answer.entry.id))
      assert.strictEqual(client.decisionWrites.getSnapshot()[0]?.status, "sending")
      assert.isUndefined(client.eventsForWrite(answer))
      const record = { ...disputeEvent, sourceEntryId: answer.entry.id }
      assert.strictEqual(log.append({ type: "event", record }), answer.cursor)
      assert.strictEqual((yield* Fiber.join(waiting)).confirmation, "confirmed")
      yield* until(() => client.eventsForWrite(answer)?.length === 1)
      assert.strictEqual(client.eventsForWrite(answer)?.[0]?.delivery.type, "pending")

      const delivered = { ...record, delivery: { type: "delivered", at: 15 } } as const
      const cursor = log.append({ type: "event", record: delivered })
      const reopened = yield* fakeCoordinator(log)
      reopened.start()
      yield* until(() => reopened.eventState.getSnapshot().status === "live")
      assert.deepStrictEqual(reopened.eventsForWrite(answer), [{ ...delivered, sessionId, cursor }])
      assert.deepStrictEqual(reopened.decisionWrites.getSnapshot(), [])

      yield* Effect.tryPromise(() =>
        client.writeDecision({
          workstreamId: workstream.id,
          idempotencyKey: "supersede",
          supersedes: [decision.id],
          choice: "Another choice",
          rationale: "Evidence",
          authority: "own-call",
          tellAgent: true
        })
      )
      assert.deepEqual(
        requests.map(({ tellAgent, entry }) => [tellAgent, entry.type]),
        [
          [true, "review"],
          [true, "decision"]
        ]
      )
    })
  )
})

it.effect("uses one pending subscription slot for aliases of a Jira issue at an added site", () =>
  Effect.gen(function* () {
    const log = coordinatorLog()
    const host = "issues.example"
    const canonical = `https://${host}/browse/APP-9`
    const alias = `https://${host}/jira/software/projects/APP/boards/1?selectedIssue=APP-9`
    const followed: Subscription = {
      ...subscription,
      target: {
        type: "forge_item",
        workstreamId: workstream.id,
        item: forgeItemRefOf(canonical, new Set([host]))!
      }
    }
    const listing = yield* Deferred.make<void>()
    const submitted: string[] = []
    const client = yield* fakeCoordinator(log, {
      ListIntegrations: () =>
        Effect.gen(function* () {
          yield* Deferred.await(listing)
          return {
            integrations: [
              {
                provider: "jira",
                host,
                login: "Engineer",
                status: { type: "ok" },
                lastPolledAt: null,
                rateLimitRemaining: null
              }
            ],
            hostsWithoutToken: []
          }
        }),
      Subscribe: ({ target }) =>
        Effect.sync(() => {
          if (target.type === "forge_item") submitted.push(target.url)
          return { subscription: followed, cursor: 1 }
        })
    })
    client.start()
    yield* until(() => client.subscriptionState.getSnapshot().status === "live")
    const send = (url: string, idempotencyKey: string) =>
      Effect.tryPromise(() =>
        client.subscribe({
          sessionId,
          target: { type: "forge_item", workstreamId: workstream.id, url },
          idempotencyKey
        })
      )
    const beforeListing = yield* send(alias, "waiting").pipe(Effect.flip)
    assert(beforeListing.cause instanceof FeedUnavailable)
    assert.deepStrictEqual(submitted, [])
    assert.deepStrictEqual(client.pending.getSnapshot(), [])
    yield* Deferred.succeed(listing, undefined)
    yield* until(() => client.integrations.getSnapshot().status === "ready")
    const first = yield* Effect.forkChild(send(canonical, "first"))
    yield* until(() => submitted.length === 1)
    const second = yield* Effect.forkChild(send(alias, "second"))
    yield* until(() => submitted.length === 2)
    assert.deepStrictEqual(submitted, [canonical, alias])
    assert.deepStrictEqual(
      client.pending.getSnapshot().map(({ input }) => input.idempotencyKey),
      ["second"]
    )
    log.append({ type: "subscription", subscription: followed })
    assert.strictEqual((yield* Fiber.join(first)).confirmation, "confirmed")
    assert.strictEqual((yield* Fiber.join(second)).confirmation, "confirmed")
  })
)

it.effect(
  "can follow Gitea after the first integrations listing recovers without opening a view",
  () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      const url = "https://git.example/o/r/pulls/3"
      const target = { type: "forge_item", workstreamId: workstream.id, url } as const
      const followed: Subscription = {
        ...subscription,
        target: { type: "forge_item", workstreamId: workstream.id, item: forgeItemRefOf(url)! }
      }
      let reads = 0
      const client = yield* fakeCoordinator(log, {
        ListIntegrations: () =>
          Effect.suspend(() =>
            ++reads < 3
              ? Effect.fail(new StoreError({ message: "Try again" }))
              : Effect.succeed({ integrations: [], hostsWithoutToken: [] })
          ),
        Subscribe: ({ target: input }) =>
          Effect.sync(() => {
            assert.deepStrictEqual(input, target)
            const cursor = log.append({ type: "subscription", subscription: followed })
            return { subscription: followed, cursor }
          })
      })
      const follow = () =>
        Effect.tryPromise(() => client.subscribe({ sessionId, target, idempotencyKey: "follow" }))
      client.start()
      yield* until(
        () =>
          client.subscriptionState.getSnapshot().status === "live" &&
          client.integrations.getSnapshot().status === "failed"
      )
      const waiting = yield* follow().pipe(Effect.flip)
      assert(waiting.cause instanceof FeedUnavailable)

      for (const [index, delay] of [1_000, 2_000].entries()) {
        yield* until(
          () => reads === index + 1 && client.integrations.getSnapshot().status === "failed"
        )
        yield* TestClock.adjust(delay - 1)
        assert.strictEqual(reads, index + 1)
        yield* TestClock.adjust(1)
        yield* until(() => reads === index + 2)
      }
      yield* until(() => client.integrations.getSnapshot().status === "ready")
      const result = yield* follow()
      assert.deepStrictEqual(result, {
        subscription: followed,
        cursor: 1,
        confirmation: "confirmed"
      })
    })
)
