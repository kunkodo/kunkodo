import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  type DeliveryOutcome,
  type EventEnvelope,
  EventId,
  forgeItemRefOf,
  SessionId,
  StoreError,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import { eventTrustRule } from "./AgentMcp.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { McpTokens } from "./McpTokens.ts"
import { SessionManager } from "./SessionManager.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { ended, logged, managerAt, newSession, quiet, startTurn, text } from "./test/TestManager.ts"
import { tempDataDir } from "./test/TestStores.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const otherSession = SessionId.make("01a28d6d-51b4-7691-9683-0000000000dd")
const item = forgeItemRefOf("https://github.com/example/project/pull/1")
if (item === undefined) throw new Error("Invalid fixture")
const comment = {
  type: "forge_comment_added",
  workstreamId,
  item,
  author: { provider: "github", login: "visitor", trust: "unvouched" },
  commentId: "1",
  body: "Consider the change."
} as const

const event = (cursor: number, sessionId: SessionId): EventEnvelope => ({
  cursor,
  record: {
    id: EventId.make(`01a28d6d-51b4-7691-9683-${String(cursor).padStart(12, "0")}`),
    sessionId,
    event: comment,
    delivery: { type: "pending" },
    createdAt: 100
  }
})

it.effect(
  "replays an unconfirmed delivery once, queues behind a busy turn and wakes an idle session",
  () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const incoming = yield* Queue.unbounded<EventEnvelope>()
      const connections = yield* Queue.unbounded<number>()
      const reports = yield* Queue.unbounded<{ cursor: number; outcome: DeliveryOutcome }>()
      let replay: EventEnvelope | undefined
      const coordinator = fakeCoordinator(undefined, {
        Events: ({ afterCursor }) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Queue.offer(connections, afterCursor ?? 0)
              return replay === undefined || replay.cursor <= (afterCursor ?? 0)
                ? Stream.fromQueue(incoming)
                : Stream.concat(Stream.make(replay), Stream.fromQueue(incoming))
            })
          ),
        ReportEventDelivery: ({ eventId, sessionId, outcome }) =>
          Effect.gen(function* () {
            const cursor = Number(eventId.slice(-12))
            const { record } = event(cursor, sessionId)
            yield* Queue.offer(reports, { cursor, outcome })
            if (cursor === 2 && replay === undefined) {
              replay = event(cursor, sessionId)
              return yield* new StoreError({ message: "No delivery reply" })
            }
            return {
              record: { ...record, delivery: { ...outcome, at: 100 } },
              cursor: cursor + 100
            }
          })
      })
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const store = yield* CoordinatorEventStore
        const tokens = yield* McpTokens
        const { id } = yield* newSession()
        const agent = yield* startTurn(id)
        assert.strictEqual(yield* Queue.take(connections), 0)
        yield* Queue.offerAll(incoming, [event(1, otherSession), event(2, id)])
        assert.deepStrictEqual(yield* Queue.take(reports), {
          cursor: 2,
          outcome: { type: "delivered" }
        })
        assert.strictEqual(yield* store.cursor, 1)
        assert.strictEqual(agent.turns.length, 1)
        assert.deepStrictEqual(yield* tokens.decisionTurn(id), { turn: 1, unvouchedEvent: false })

        yield* TestClock.adjust("1 second")
        assert.strictEqual(yield* Queue.take(connections), 1)
        assert.deepStrictEqual(yield* Queue.take(reports), {
          cursor: 2,
          outcome: { type: "delivered" }
        })
        agent.emit(ended)
        const received = yield* agent.nextTurn
        assert.include(received.context, eventTrustRule)
        assert.deepStrictEqual(yield* tokens.decisionTurn(id), { turn: 2, unvouchedEvent: true })
        agent.emit(ended)
        yield* logged(id, "idle: end_turn", 2)

        yield* Queue.offer(incoming, event(3, id))
        assert.deepStrictEqual(yield* Queue.take(reports), {
          cursor: 3,
          outcome: { type: "delivered" }
        })
        assert.notStrictEqual((yield* agent.nextTurn).messageId, received.messageId)
        const { updates } = yield* manager.readUpdates(id, { limit: 100 })
        assert.deepStrictEqual(
          updates.flatMap(({ update }) =>
            update.sessionUpdate === "user_message" && update.origin?.type === "event"
              ? [update.origin.event]
              : []
          ),
          [comment, comment]
        )
        agent.emit(ended)
        yield* logged(id, "idle: end_turn", 3)
        yield* manager.prompt(id, text("plain"))
        yield* agent.nextTurn
        assert.deepStrictEqual(yield* tokens.decisionTurn(id), { turn: 4, unvouchedEvent: false })
        assert.strictEqual(yield* store.cursor, 3)
      }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)

      yield* Effect.gen(function* () {
        assert.strictEqual(yield* Queue.take(connections), 3)
      }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    }).pipe(Effect.provide(NodeServices.layer))
)

it.effect(
  "reconciles sessions already closed, retries a new close and reports its event undelivered",
  () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const alreadyClosed = yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const { id } = yield* newSession()
        yield* manager.close(id)
        return id
      }).pipe(Effect.provide(managerAt(dataDir)), Effect.scoped)

      const closeCalls = yield* Queue.unbounded<SessionId>()
      const incoming = yield* Queue.unbounded<EventEnvelope>()
      const reports = yield* Queue.unbounded<DeliveryOutcome>()
      let retry = false
      const coordinator = fakeCoordinator(undefined, {
        Events: () => Stream.fromQueue(incoming),
        EndSessionSubscriptions: ({ sessionId }) =>
          Effect.gen(function* () {
            yield* Queue.offer(closeCalls, sessionId)
            if (sessionId !== alreadyClosed && !retry) {
              retry = true
              return yield* new StoreError({ message: "No close reply" })
            }
            return { subscriptions: [], cursor: null }
          }),
        ReportEventDelivery: ({ sessionId, outcome }) =>
          Effect.gen(function* () {
            yield* Queue.offer(reports, outcome)
            const { record } = event(1, sessionId)
            return { record: { ...record, delivery: { ...outcome, at: 100 } }, cursor: 2 }
          })
      })
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        assert.strictEqual(yield* Queue.take(closeCalls), alreadyClosed)
        const { id } = yield* newSession()
        assert.isDefined((yield* manager.close(id)).closedAt)
        assert.strictEqual(yield* Queue.take(closeCalls), id)
        yield* Queue.offer(incoming, event(1, id))
        assert.deepStrictEqual(yield* Queue.take(reports), {
          type: "undelivered",
          reason: "session_closed"
        })
        yield* TestClock.adjust("1 second")
        assert.strictEqual(yield* Queue.take(closeCalls), id)
        yield* quiet
        assert.strictEqual(yield* (yield* CoordinatorEventStore).cursor, 1)
      }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    }).pipe(Effect.provide(NodeServices.layer))
)
