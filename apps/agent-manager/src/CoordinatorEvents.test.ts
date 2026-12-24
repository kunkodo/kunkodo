import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  type AgentEvent,
  ChangeLogId,
  type DeliveryOutcome,
  EnablementId,
  EntryId,
  EventDeliveryConflict,
  type EventEnvelope,
  EventId,
  forgeItemRefOf,
  ManagerId,
  SessionId,
  SessionNotOnMachine,
  StoreError,
  WorkflowId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Fiber, Option, Queue, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { eventTrustRule } from "./AgentMcp.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { McpTokens } from "./McpTokens.ts"
import { SessionManager } from "./SessionManager.ts"
import { FakeDriver } from "./test/FakeDriver.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { ended, logged, managerAt, newSession, quiet, startTurn, text } from "./test/TestManager.ts"
import { allow, refuse, tempDataDir } from "./test/TestStores.ts"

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

/** Where the sessions' reader is in the log, by default the one with no identity of a fake. */
const cursorIn = (store: typeof CoordinatorEventStore.Service, logId = "") =>
  Effect.map(store.cursor("sessions", logId), Option.getOrUndefined)

const event = (
  cursor: number,
  sessionId: SessionId,
  payload: AgentEvent = comment
): EventEnvelope => ({
  cursor,
  record: {
    id: EventId.make(`01a28d6d-51b4-7691-9683-${String(cursor).padStart(12, "0")}`),
    subscriber: { type: "session", sessionId },
    event: payload,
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
        assert.strictEqual(yield* cursorIn(store), 1)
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
        assert.strictEqual(yield* cursorIn(store), 3)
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
        assert.strictEqual(yield* cursorIn(yield* CoordinatorEventStore), 1)
      }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    }).pipe(Effect.provide(NodeServices.layer))
)

const decision = {
  type: "decision_disputed",
  workstreamId,
  decisionId: EntryId.make("01a28d6d-51b4-7691-9683-0000000000aa"),
  author: { type: "person", name: "Engineer" },
  reason: "Consider the review."
} as const

it.effect("flags a future trust level and trusts engineer and vouched events", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    yield* Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const tokens = yield* McpTokens
      const { id } = yield* newSession()
      for (const trust of ["future_level", "engineer", "vouched"]) {
        const sent = yield* manager.sendEvent(
          id,
          { ...comment, author: { ...comment.author, trust } },
          trust
        )
        const agent = driver.sessions[0] ?? (yield* driver.nextSession)
        assert.strictEqual((yield* agent.nextTurn).messageId, sent.messageId)
        assert.strictEqual(
          (yield* tokens.decisionTurn(id)).unvouchedEvent,
          trust === "future_level",
          trust
        )
        agent.emit(ended)
      }
    }).pipe(Effect.provide(managerAt(dataDir)), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("starts each reconnect delay at one second after a healthy connection", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const disconnect = yield* Queue.unbounded<void>()
    let connections = 0
    const coordinator = fakeCoordinator(undefined, {
      Events: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            connections++
            yield* Queue.take(disconnect)
            return Stream.empty
          })
        )
    })
    yield* Effect.gen(function* () {
      yield* quiet
      assert.strictEqual(connections, 1)
      for (const expected of [2, 3]) {
        yield* Queue.offer(disconnect, undefined)
        yield* TestClock.adjust("999 millis")
        assert.strictEqual(connections, expected - 1)
        yield* TestClock.adjust("1 millis")
        assert.strictEqual(connections, expected)
      }
    }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect(
  "passes over a corrupt session, an unknown kind and a workflow's, then checkpoints a conflict",
  () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const incoming = yield* Queue.unbounded<EventEnvelope>()
      const reported = yield* Queue.unbounded<string>()
      const asked: Array<string | undefined> = []
      const coordinator = fakeCoordinator(undefined, {
        Events: ({ managerId }) => {
          asked.push(managerId)
          return Stream.fromQueue(incoming)
        },
        ReportEventDelivery: ({ eventId }) =>
          Effect.gen(function* () {
            yield* Queue.offer(reported, eventId)
            return yield* new EventDeliveryConflict({ eventId, delivery: "dismissed" })
          })
      })
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const store = yield* CoordinatorEventStore
        const driver = yield* FakeDriver
        const corrupt = yield* newSession()
        const good = yield* newSession()
        yield* sql`UPDATE sessions SET config = '{}' WHERE id = ${corrupt.id}`
        const final = event(4, good.id, decision)
        // Not asked for until something here runs a workflow; told to nobody.
        const forWorkflow = {
          ...event(3, good.id, decision),
          record: {
            ...event(3, good.id, decision).record,
            subscriber: {
              type: "workflow",
              managerId: ManagerId.make("0f".repeat(16)),
              enablementId: EnablementId.make("01a28d6d-51b4-7691-9683-0000000000ee"),
              workflowId: WorkflowId.make("01a28d6d-51b4-7691-9683-0000000000ff"),
              version: 1
            }
          }
        } as const
        yield* Queue.offerAll(incoming, [
          event(1, corrupt.id),
          event(2, good.id, { type: "unknown", raw: { type: "future_event" } }),
          forWorkflow,
          final
        ])
        yield* quiet
        assert.deepStrictEqual(asked, [undefined])
        assert.strictEqual(yield* cursorIn(store), 4)
        assert.strictEqual(yield* Queue.take(reported), final.record.id)
        assert.strictEqual(yield* Queue.size(reported), 0)
        const run = yield* driver.nextSession
        assert.isUndefined((yield* run.nextTurn).context)
        assert.strictEqual(run.turns.length, 1)
      }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    }).pipe(Effect.provide(NodeServices.layer))
)

for (const kind of ["claude", "codex"] as const) {
  it.effect(`keeps a queued event through cancel on the ${kind} session path`, () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const { id } = yield* newSession({ agent: kind })
        const runner = yield* startTurn(id)
        const sent = yield* manager.sendEvent(id, decision, "queued-event")
        const prompt = yield* manager.prompt(id, text("waiting engineer prompt"))
        const another = yield* manager.sendEvent(id, decision, "another-event")
        yield* manager.cancel(id)
        yield* runner.nextTurn
        runner.emit(ended)
        yield* runner.nextTurn
        yield* quiet
        assert.deepStrictEqual(
          runner.turns.slice(1).map(({ messageId }) => messageId),
          [sent.messageId, another.messageId]
        )
        // The notice names the prompt it dropped, so a client keeps the events.
        const { updates } = yield* manager.readUpdates(id, { limit: 100 })
        const notices = updates.flatMap(({ update }) =>
          update.sessionUpdate === "notice" && update.droppedMessageIds !== undefined
            ? [update.droppedMessageIds]
            : []
        )
        assert.deepStrictEqual(notices, [[prompt.messageId]])
      }).pipe(Effect.provide(managerAt(dataDir, undefined, undefined, kind)), Effect.scoped)
    }).pipe(Effect.provide(NodeServices.layer))
  )
}

it.effect("waits for a close to commit before reporting its event undelivered", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const incoming = yield* Queue.unbounded<EventEnvelope>()
    const reports = yield* Queue.unbounded<DeliveryOutcome>()
    let pending: EventEnvelope | undefined
    const coordinator = fakeCoordinator(undefined, {
      Events: () => (pending === undefined ? Stream.fromQueue(incoming) : Stream.make(pending)),
      ReportEventDelivery: ({ sessionId, outcome }) =>
        Effect.gen(function* () {
          yield* Queue.offer(reports, outcome)
          return {
            record: { ...event(1, sessionId).record, delivery: { ...outcome, at: 100 } },
            cursor: 2
          }
        })
    })
    yield* Effect.gen(function* () {
      const manager = yield* SessionManager
      const driver = yield* FakeDriver
      const store = yield* CoordinatorEventStore
      const { id } = yield* newSession()
      const agent = yield* startTurn(id)
      driver.ignoreInterrupt = true
      const closing = yield* manager.close(id).pipe(Effect.forkChild)
      yield* quiet
      assert.strictEqual(agent.interrupts, 1)
      assert.isUndefined((yield* manager.get(id)).closedAt)
      pending = event(1, id)
      yield* Queue.offer(incoming, pending)
      yield* quiet
      assert.strictEqual(yield* Queue.size(reports), 0)
      assert.strictEqual(yield* cursorIn(store), 0)
      agent.emit({ type: "turn_ended", stopReason: "cancelled" })
      assert.isDefined((yield* Fiber.join(closing)).closedAt)
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Queue.take(reports), {
        type: "undelivered",
        reason: "session_closed"
      })
    }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("remembers which closures were confirmed across reconnects and restarts", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const disconnect = yield* Queue.unbounded<void>()
    let connections = 0
    const reports: Array<SessionId> = []
    const coordinator = fakeCoordinator(undefined, {
      Events: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            connections++
            yield* Queue.take(disconnect)
            return Stream.empty
          })
        ),
      EndSessionSubscriptions: ({ sessionId }) =>
        Effect.sync(() => {
          reports.push(sessionId)
          return { subscriptions: [], cursor: null }
        })
    })
    const closed = yield* Effect.gen(function* () {
      const manager = yield* SessionManager
      const { id } = yield* newSession()
      yield* manager.close(id)
      yield* quiet
      assert.deepStrictEqual(reports, [id])
      yield* Queue.offer(disconnect, undefined)
      yield* TestClock.adjust("1 second")
      yield* quiet
      assert.strictEqual(connections, 2)
      assert.deepStrictEqual(reports, [id])
      return id
    }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    yield* quiet.pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    assert.deepStrictEqual(reports, [closed])
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("reads each change log from its own cursor, and reports closures to each", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    const [first, second] = [
      ChangeLogId.make("01a28d6d-51b4-7691-9683-00000000001a"),
      ChangeLogId.make("01a28d6d-51b4-7691-9683-00000000001b")
    ]
    const disconnect = yield* Queue.unbounded<void>()
    const reports: Array<readonly [ChangeLogId, SessionId]> = []
    const asked: Array<readonly [ChangeLogId, number]> = []
    const delivered: Array<EventId> = []
    // What the Coordinator at the address has, which changes under the reader.
    let log: { id: ChangeLogId; headCursor: number; events: ReadonlyArray<EventEnvelope> } = {
      id: first,
      headCursor: 50,
      events: []
    }
    const coordinator = fakeCoordinator(undefined, {
      Health: () =>
        Effect.sync(() => ({
          status: "ok",
          version: "0.9.0",
          changeLogId: log.id,
          headCursor: log.headCursor,
          time: 1
        })),
      Events: ({ afterCursor = 0 }) => {
        asked.push([log.id, afterCursor])
        return Stream.concat(
          Stream.fromIterable(log.events.filter(({ cursor }) => cursor > afterCursor)),
          Stream.unwrap(Effect.as(Queue.take(disconnect), Stream.empty))
        )
      },
      EndSessionSubscriptions: ({ sessionId }) =>
        Effect.sync(() => {
          reports.push([log.id, sessionId])
          return { subscriptions: [], cursor: null }
        }),
      ReportEventDelivery: ({ sessionId, eventId, outcome }) =>
        Effect.sync(() => {
          delivered.push(eventId)
          return {
            record: { ...event(1, sessionId).record, delivery: { ...outcome, at: 100 } },
            cursor: log.headCursor
          }
        })
    })
    yield* Effect.gen(function* () {
      const manager = yield* SessionManager
      const store = yield* CoordinatorEventStore
      const { id: closed } = yield* newSession()
      yield* manager.close(closed)
      const { id } = yield* newSession()
      const reconnected = Effect.gen(function* () {
        yield* Queue.offer(disconnect, undefined)
        yield* TestClock.adjust("1 second")
        yield* quiet
      })
      log = { ...log, events: [event(40, id)] }
      yield* reconnected
      assert.strictEqual(yield* cursorIn(store, first), 40)

      // Another Coordinator, or this one's database made anew: its log is short.
      const other = event(3, id)
      log = { id: second, headCursor: 5, events: [other] }
      yield* reconnected
      assert.deepStrictEqual(asked.at(-1), [second, 0])
      assert.strictEqual(delivered.at(-1), other.record.id)
      assert.strictEqual(yield* cursorIn(store, second), 3)
      // The first again: nothing is read or reported twice.
      log = { id: first, headCursor: 60, events: [] }
      yield* reconnected
      assert.deepStrictEqual(asked.at(-1), [first, 40])
      assert.deepStrictEqual(reports, [
        [first, closed],
        [second, closed]
      ])

      // Restored from a backup, it is the same log by its name alone.
      const later = event(12, id)
      log = { id: first, headCursor: 12, events: [later] }
      yield* reconnected
      assert.deepStrictEqual(asked.at(-1), [first, 0])
      assert.strictEqual(delivered.at(-1), later.record.id)
      assert.deepStrictEqual(reports.at(-1), [first, closed])
      assert.lengthOf(reports, 3)
      assert.strictEqual(yield* cursorIn(store, second), 3)
    }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect(
  "reads again, and reports closures again, when the other reader finds the log went back",
  () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const changeLogId = ChangeLogId.make("01a28d6d-51b4-7691-9683-00000000001a")
      const asked: Array<number> = []
      const reports: Array<SessionId> = []
      const coordinator = fakeCoordinator(undefined, {
        Health: () =>
          Effect.succeed({ status: "ok", version: "0.9.0", changeLogId, headCursor: 70, time: 1 }),
        // A stream that stays open: nothing but the other reader says it.
        Events: ({ afterCursor = 0 }) => {
          asked.push(afterCursor)
          return Stream.never
        },
        EndSessionSubscriptions: ({ sessionId }) =>
          Effect.sync(() => {
            reports.push(sessionId)
            return { subscriptions: [], cursor: null }
          })
      })
      yield* Effect.gen(function* () {
        const manager = yield* SessionManager
        const store = yield* CoordinatorEventStore
        const { id } = yield* newSession()
        yield* manager.close(id)
        yield* quiet
        yield* store.advance("sessions", changeLogId, 0, 60)
        yield* store.moveBack("workflows", changeLogId, 500)
        yield* quiet
        assert.deepStrictEqual([asked, reports], [[0], [id]])
        yield* store.resume("workflows", { id: changeLogId, headCursor: 70 })
        yield* quiet
        assert.deepStrictEqual(asked, [0, 0])
        assert.deepStrictEqual(reports, [id, id])
      }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
    }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("lets go of the closure of a session that the Coordinator has on another machine", () =>
  Effect.gen(function* () {
    const dataDir = yield* tempDataDir
    let reports = 0
    const coordinator = fakeCoordinator(undefined, {
      Events: () => Stream.never,
      EndSessionSubscriptions: ({ sessionId }) =>
        Effect.suspend(() => {
          reports++
          return Effect.fail(new SessionNotOnMachine({ sessionId }))
        })
    })
    yield* Effect.gen(function* () {
      const manager = yield* SessionManager
      const store = yield* CoordinatorEventStore
      const { id } = yield* newSession()
      yield* manager.close(id)
      yield* TestClock.adjust("5 minutes")
      yield* quiet
      assert.strictEqual(reports, 1)
      assert.deepStrictEqual(yield* store.pendingClosures(""), [])
    }).pipe(Effect.provide(managerAt(dataDir, undefined, coordinator)), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("retries a passing error at prompt acceptance before checkpointing the event", () =>
  Effect.gen(function* () {
    const dir = yield* tempDataDir
    const incoming = yield* Queue.unbounded<EventEnvelope>()
    const connected = yield* Queue.unbounded<number>()
    const reports = yield* Queue.unbounded<DeliveryOutcome>()
    let first: EventEnvelope | undefined
    const coordinator = fakeCoordinator(undefined, {
      Events: ({ afterCursor = 0 }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Queue.offer(connected, afterCursor)
            return first !== undefined && afterCursor < first.cursor
              ? Stream.make(first)
              : Stream.fromQueue(incoming)
          })
        ),
      ReportEventDelivery: ({ sessionId, outcome }) =>
        Effect.gen(function* () {
          yield* Queue.offer(reports, outcome)
          return {
            record: { ...event(1, sessionId).record, delivery: { ...outcome, at: 100 } },
            cursor: 2
          }
        })
    })
    yield* Effect.gen(function* () {
      const { id } = yield* newSession()
      const store = yield* CoordinatorEventStore
      assert.strictEqual(yield* Queue.take(connected), 0)
      yield* refuse("INSERT ON prompts")
      first = event(1, id)
      yield* Queue.offer(incoming, first)
      yield* quiet
      assert.strictEqual(yield* cursorIn(store), 0)
      assert.strictEqual(yield* Queue.size(reports), 0)
      yield* allow
      yield* TestClock.adjust("1 second")
      assert.strictEqual(yield* Queue.take(connected), 0)
      assert.deepStrictEqual(yield* Queue.take(reports), { type: "delivered" })
    }).pipe(Effect.provide(managerAt(dir, undefined, coordinator)), Effect.scoped)
  }).pipe(Effect.provide(NodeServices.layer))
)
