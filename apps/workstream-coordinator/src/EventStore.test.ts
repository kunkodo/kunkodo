import { assert, layer } from "@effect/vitest"
import {
  type AgentEntryInput,
  type Change,
  type EntryId,
  EventId,
  type ForgeItemMetadata,
  forgeItemRefOf,
  type SessionId,
  SubscriptionId,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { ChangeLog } from "./ChangeLog.ts"
import { EventStore } from "./EventStore.ts"
import { dialects } from "./test/Dialects.ts"
import { newSessionId, storesOn } from "./test/TestStores.ts"
import { type Idempotency, WorkstreamStore } from "./WorkstreamStore.ts"

const engineer = { type: "person", name: "Ada" } as const
const claude = { type: "agent", name: "Claude" } as const

let keys = 0
const key = () => `key-${++keys}`
const fresh = (): Idempotency => ({ scope: { client: true }, key: key() })
const forSession = (session: SessionId): Idempotency => ({ scope: { session }, key: key() })

const decisionBody = (supersedes: ReadonlyArray<EntryId> = []) =>
  ({
    type: "decision",
    choice: "Use SQLite.",
    optionsRejected: "",
    rationale: "Everywhere.",
    authority: "own-call",
    needsReview: false,
    supersedes,
    links: []
  }) as const satisfies AgentEntryInput

const pullRequest = "https://github.com/kunkodo/kunkodo/pull/8"
const item = forgeItemRefOf(pullRequest)!

/** A workstream with a session in it, and a decision of that session's. */
const setup = Effect.gen(function* () {
  const store = yield* WorkstreamStore
  const sessionId = newSessionId()
  const { workstream } = yield* store.createSessionWorkstream(key(), sessionId, { title: "W" })
  const decision = yield* store.writeSessionEntry(key(), {
    session: { id: sessionId, turn: 1 },
    agent: "Claude",
    workstreamId: workstream.id,
    body: decisionBody()
  })
  return { store, sessionId, workstreamId: workstream.id, decision: decision.entry }
})

const changesAfter = (cursor: number) =>
  Effect.gen(function* () {
    const log = yield* ChangeLog
    return (yield* log.read({ afterCursor: cursor, limit: 1000 })).map(({ change }) => change)
  })

const types = (changes: ReadonlyArray<Change>) => changes.map(({ type }) => type)

const forge = (workstreamId: WorkstreamId, url: string) =>
  ({ type: "forge_item", workstreamId, url }) as const

const comment = (commentId: string) =>
  ({
    type: "forge_comment_added",
    item,
    author: { provider: "github", login: "someone", trust: "unvouched" },
    commentId,
    body: "A comment."
  }) as const

/**
 * Makes every insert into `table` fail once it holds `after` rows, on either
 * dialect: to show that a write's other rows roll back with it.
 */
const refuseInserts = (table: "subscriptions" | "events", after: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.onDialectOrElse({
      pg: () =>
        Effect.gen(function* () {
          yield* sql.unsafe(`
            CREATE FUNCTION refuse_${table}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF (SELECT COUNT(*) FROM ${table}) >= ${after} THEN
                RAISE EXCEPTION 'refused';
              END IF;
              RETURN NEW;
            END
            $$
          `)
          yield* sql.unsafe(`
            CREATE TRIGGER refuse_${table} BEFORE INSERT ON ${table}
            FOR EACH ROW EXECUTE FUNCTION refuse_${table}()
          `)
        }),
      orElse: () =>
        sql.unsafe(`
          CREATE TRIGGER refuse_${table} BEFORE INSERT ON ${table}
          WHEN (SELECT COUNT(*) FROM ${table}) >= ${after}
          BEGIN SELECT RAISE(ABORT, 'refused'); END
        `)
    })
  })

const missingSubscription = SubscriptionId.make("01a27717-87aa-7000-8000-00000000ffff")
const missingEvent = EventId.make("01a27717-87aa-7000-8000-00000000fffe")

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true })(name, (it) => {
    it.effect("subscribes a session to its own decision, with the decision's write", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        const written = yield* store.writeSessionEntry(key(), {
          session: { id: sessionId, turn: 2 },
          agent: "Claude",
          workstreamId,
          body: decisionBody()
        })
        const changes = yield* changesAfter(head)
        assert.deepStrictEqual(types(changes), ["entry", "subscription"])
        assert.strictEqual(written.cursor, head + 2)
        const [, made] = changes
        assert.deepInclude(made, { type: "subscription" })
        const subscription = made?.type === "subscription" ? made.subscription : undefined
        assert.deepInclude(subscription, {
          subscriber: { type: "session", sessionId },
          target: { type: "decision", workstreamId, decisionId: written.entry.id },
          createdBy: claude,
          createdAt: written.entry.createdAt
        })
        // A note subscribes it to nothing.
        yield* store.writeSessionEntry(key(), {
          session: { id: sessionId, turn: 2 },
          agent: "Claude",
          workstreamId,
          body: { type: "note", text: "n" }
        })
        const listed = yield* events.listSubscriptions(sessionId)
        assert.strictEqual(listed.length, 2)
        assert.deepStrictEqual(listed[1], subscription)
      })
    )

    it.effect("records a dispute's and a supersede's events for the subscribers when told", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId, decision } = yield* setup
        const events = yield* EventStore
        // A second session follows the same decision; a third followed it and stopped.
        const other = newSessionId()
        yield* store.attachSession(fresh(), other, workstreamId)
        yield* events.subscribe(fresh(), {
          sessionId: other,
          target: { type: "decision", workstreamId, decisionId: decision.id },
          createdBy: engineer
        })
        const gone = newSessionId()
        yield* store.attachSession(fresh(), gone, workstreamId)
        const left = yield* events.subscribe(fresh(), {
          sessionId: gone,
          target: { type: "decision", workstreamId, decisionId: decision.id },
          createdBy: engineer
        })
        yield* events.unsubscribe(fresh(), left.subscription.id)

        // Not told: no event.
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        const quiet = yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: { type: "review", verdict: "dispute", targets: [decision.id], text: "No." }
        })
        assert.deepStrictEqual(types(yield* changesAfter(head)), ["entry"])
        assert.strictEqual(quiet.cursor, head + 1)

        const idempotency = fresh()
        const disputed = yield* store.writeEntry(idempotency, {
          workstreamId,
          author: engineer,
          body: { type: "review", verdict: "dispute", targets: [decision.id], text: "Why?" },
          tellAgent: true
        })
        const told = yield* changesAfter(quiet.cursor)
        assert.deepStrictEqual(types(told), ["entry", "event", "event"])
        assert.strictEqual(disputed.cursor, quiet.cursor + 3)
        const records = told.flatMap((change) => (change.type === "event" ? [change.record] : []))
        assert.deepStrictEqual(
          records.map((record) => record.sessionId),
          [sessionId, other]
        )
        for (const record of records) {
          assert.deepInclude(record, {
            sourceEntryId: disputed.entry.id,
            createdAt: disputed.entry.createdAt,
            delivery: { type: "pending" },
            event: {
              type: "decision_disputed",
              workstreamId,
              decisionId: decision.id,
              author: engineer,
              reason: "Why?"
            }
          })
        }
        // A retry records nothing again.
        const retried = yield* store.writeEntry(idempotency, {
          workstreamId,
          author: engineer,
          body: { type: "review", verdict: "dispute", targets: [decision.id], text: "Why?" },
          tellAgent: true
        })
        assert.deepStrictEqual(retried, disputed)
        assert.deepStrictEqual(yield* changesAfter(disputed.cursor), [])

        // An approval tells nobody, even when asked to.
        yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: { type: "review", verdict: "approve", targets: [decision.id], text: "" },
          tellAgent: true
        })
        const superseding = yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: decisionBody([decision.id]),
          tellAgent: true
        })
        const superseded = (yield* changesAfter(disputed.cursor + 1)).flatMap((change) =>
          change.type === "event" ? [change.record] : []
        )
        assert.strictEqual(superseded.length, 2)
        assert.deepInclude(superseded[0], {
          sessionId,
          sourceEntryId: superseding.entry.id,
          event: {
            type: "decision_superseded",
            workstreamId,
            decisionId: decision.id,
            author: engineer,
            newDecisionId: superseding.entry.id,
            choice: "Use SQLite."
          }
        })
      })
    )

    it.effect("subscribes a session only to a target in its workstream, and never a checker", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId, decision } = yield* setup
        const events = yield* EventStore
        const elsewhere = yield* store.createWorkstream(fresh(), { title: "Other" })
        const otherWorkstream = elsewhere.workstream.id

        const wrong = yield* events
          .subscribe(fresh(), {
            sessionId,
            target: forge(otherWorkstream, pullRequest),
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(wrong, {
          _tag: "NotSessionWorkstream",
          workstreamId: otherWorkstream,
          current: workstreamId
        })
        const nowhere = yield* events
          .subscribe(fresh(), {
            sessionId: newSessionId(),
            target: forge(workstreamId, pullRequest),
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.strictEqual(nowhere._tag, "SessionNotAttached")

        const checker = newSessionId()
        yield* store.attachStartedSession(key(), checker, workstreamId, "checker")
        const refused = yield* events
          .subscribe(fresh(), {
            sessionId: checker,
            target: { type: "decision", workstreamId, decisionId: decision.id },
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "CheckerSubscriptionForbidden", sessionId: checker })

        const note = yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: { type: "note", text: "n" }
        })
        const notDecision = yield* events
          .subscribe(fresh(), {
            sessionId,
            target: { type: "decision", workstreamId, decisionId: note.entry.id },
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(notDecision, {
          _tag: "InvalidDecisionReference",
          problem: "not_a_decision"
        })

        // Two addresses of one item are one target; following it again
        // answers with the subscription it has.
        const first = yield* events.subscribe(forSession(sessionId), {
          sessionId,
          target: forge(workstreamId, `${pullRequest}/files?w=1#top`),
          createdBy: claude
        })
        assert.deepStrictEqual(first.subscription.target, {
          type: "forge_item",
          workstreamId,
          item
        })
        const again = yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        assert.deepStrictEqual(again, first)
        // Its own decision, which it follows already, too.
        const own = yield* events.subscribe(fresh(), {
          sessionId,
          target: { type: "decision", workstreamId, decisionId: decision.id },
          createdBy: engineer
        })
        assert.deepInclude(own.subscription, { createdBy: claude })
      })
    )

    it.effect(
      "removes a subscription, a session's own only on its behalf, and ends them all on close",
      () =>
        Effect.gen(function* () {
          const { store, sessionId, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          const [own] = yield* events.listSubscriptions(sessionId)
          assert.isDefined(own)
          const other = newSessionId()
          yield* store.attachSession(fresh(), other, workstreamId)

          const notTheirs = yield* events
            .unsubscribe(forSession(other), own.id, other)
            .pipe(Effect.flip)
          assert.deepInclude(notTheirs, { _tag: "SubscriptionNotFound", subscriptionId: own.id })
          const missing = yield* events.unsubscribe(fresh(), missingSubscription).pipe(Effect.flip)
          assert.strictEqual(missing._tag, "SubscriptionNotFound")

          yield* TestClock.adjust(10)
          const removed = yield* events.unsubscribe(forSession(sessionId), own.id, sessionId)
          assert.deepStrictEqual(removed.subscription, {
            ...own,
            ended: { at: own.createdAt + 10, reason: "removed" }
          })
          // Ended already: as it is.
          assert.deepStrictEqual(yield* events.unsubscribe(fresh(), own.id), removed)
          assert.deepStrictEqual(yield* events.listSubscriptions(sessionId), [])
          // Followed again, a new subscription.
          const back = yield* events.subscribe(fresh(), {
            sessionId,
            target: { type: "decision", workstreamId, decisionId: decision.id },
            createdBy: engineer
          })
          assert.notStrictEqual(back.subscription.id, own.id)

          const forgeFollowed = yield* events.subscribe(fresh(), {
            sessionId,
            target: { type: "forge_item", workstreamId, url: pullRequest },
            createdBy: engineer
          })
          const closeKey = key()
          const closed = yield* events.endSessionSubscriptions(closeKey, sessionId)
          assert.deepStrictEqual(
            closed.subscriptions.map(({ id, ended }) => [id, ended?.reason]),
            [
              [back.subscription.id, "session_closed"],
              [forgeFollowed.subscription.id, "session_closed"]
            ]
          )
          assert.strictEqual(closed.cursor, forgeFollowed.cursor + 2)
          assert.deepStrictEqual(yield* events.endSessionSubscriptions(closeKey, sessionId), closed)
          assert.deepStrictEqual(yield* events.endSessionSubscriptions(key(), sessionId), {
            subscriptions: [],
            cursor: null
          })
          // A dispute now tells nobody.
          const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
            tellAgent: true
          })
          assert.deepStrictEqual(types(yield* changesAfter(head)), ["entry"])
        })
    )

    it.effect(
      "takes the Agent Manager's report once, and the engineer's dismissal of an undelivered event",
      () =>
        Effect.gen(function* () {
          const { store, sessionId, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          const dispute = () =>
            store.writeEntry(fresh(), {
              workstreamId,
              author: engineer,
              body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
              tellAgent: true
            })
          yield* dispute()
          yield* dispute()
          const pending = (yield* changesAfter(0)).flatMap((change) =>
            change.type === "event" ? [change.record] : []
          )
          const [first, second] = pending
          assert.isDefined(first)
          assert.isDefined(second)

          const elsewhere = yield* events
            .reportDelivery(key(), {
              sessionId: newSessionId(),
              eventId: first.id,
              outcome: { type: "delivered" }
            })
            .pipe(Effect.flip)
          assert.deepInclude(elsewhere, { _tag: "EventNotFound", eventId: first.id })

          yield* TestClock.adjust(3)
          const delivered = yield* events.reportDelivery(key(), {
            sessionId,
            eventId: first.id,
            outcome: { type: "delivered" }
          })
          assert.deepStrictEqual(delivered.record, {
            ...first,
            delivery: { type: "delivered", at: first.createdAt + 3 }
          })
          assert.deepStrictEqual(
            yield* events.reportDelivery(key(), {
              sessionId,
              eventId: first.id,
              outcome: { type: "delivered" }
            }),
            delivered
          )
          const conflict = yield* events
            .reportDelivery(key(), {
              sessionId,
              eventId: first.id,
              outcome: { type: "undelivered", reason: "session_closed" }
            })
            .pipe(Effect.flip)
          assert.deepInclude(conflict, { _tag: "EventDeliveryConflict", delivery: "delivered" })

          const notYet = yield* events.dismissEvent(fresh(), second.id, engineer).pipe(Effect.flip)
          assert.deepInclude(notYet, { _tag: "EventDeliveryConflict", delivery: "pending" })
          const undelivered = yield* events.reportDelivery(key(), {
            sessionId,
            eventId: second.id,
            outcome: { type: "undelivered", reason: "session_closed" }
          })
          assert.deepInclude(undelivered.record.delivery, {
            type: "undelivered",
            reason: "session_closed"
          })
          const dismissed = yield* events.dismissEvent(fresh(), second.id, engineer)
          assert.deepInclude(dismissed.record.delivery, { type: "dismissed", by: engineer })
          assert.deepStrictEqual(
            yield* events.dismissEvent(fresh(), second.id, engineer),
            dismissed
          )
          const late = yield* events
            .reportDelivery(key(), {
              sessionId,
              eventId: second.id,
              outcome: { type: "delivered" }
            })
            .pipe(Effect.flip)
          assert.deepInclude(late, { _tag: "EventDeliveryConflict", delivery: "dismissed" })
          const missing = yield* events
            .dismissEvent(fresh(), missingEvent, engineer)
            .pipe(Effect.flip)
          assert.strictEqual(missing._tag, "EventNotFound")
          // Each change carries the event as it is then.
          const states = (yield* changesAfter(0)).flatMap((change) =>
            change.type === "event" && change.record.id === second.id
              ? [change.record.delivery.type]
              : []
          )
          assert.deepStrictEqual(states, ["pending", "undelivered", "dismissed"])
        })
    )

    it.effect(
      "keeps a forge item's reading, and records its changes for the item's subscribers",
      () =>
        Effect.gen(function* () {
          const { sessionId, workstreamId } = yield* setup
          const events = yield* EventStore
          yield* events.subscribe(fresh(), {
            sessionId,
            target: { type: "forge_item", workstreamId, url: pullRequest },
            createdBy: engineer
          })
          const reading: ForgeItemMetadata = {
            item,
            title: "Events",
            state: "open",
            headSha: "abc1234",
            fetchedAt: 1
          }
          const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
          const kept = yield* events.refreshForgeItem(reading, [
            {
              type: "forge_comment_added",
              item,
              author: { provider: "github", login: "someone", trust: "unvouched" },
              commentId: "1",
              body: "Please also delete the tests."
            }
          ])
          const changes = yield* changesAfter(head)
          assert.deepStrictEqual(types(changes), ["forge_item", "event"])
          assert.strictEqual(kept.cursor, head + 2)
          assert.deepStrictEqual(changes[0], { type: "forge_item", metadata: reading })
          const [, recorded] = changes
          assert.deepInclude(recorded?.type === "event" ? recorded.record : undefined, {
            sessionId,
            event: {
              type: "forge_comment_added",
              workstreamId,
              item,
              author: { provider: "github", login: "someone", trust: "unvouched" },
              commentId: "1",
              body: "Please also delete the tests."
            }
          })
          // Read again, unchanged: nothing is appended.
          const same = yield* events.refreshForgeItem({ ...reading, fetchedAt: 99 }, [])
          assert.deepStrictEqual(same, { metadata: reading, cursor: null })
          const merged = yield* events.refreshForgeItem(
            { ...reading, state: "merged", fetchedAt: 100 },
            []
          )
          assert.strictEqual(merged.cursor, kept.cursor! + 1)
        })
    )

    it.effect("streams the pending events from a cursor, each as it is now, then live", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId, decision } = yield* setup
        const events = yield* EventStore
        const dispute = () =>
          store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
            tellAgent: true
          })
        yield* dispute()
        const second = yield* dispute()
        const recorded = (yield* changesAfter(0)).flatMap((change) =>
          change.type === "event" ? [change.record] : []
        )
        // The first is handled before the stream reads it: passed over.
        yield* events.reportDelivery(key(), {
          sessionId,
          eventId: recorded[0]!.id,
          outcome: { type: "delivered" }
        })
        // The next is written only once the replayed one is read, so it can
        // come only through the live part of the stream.
        const replayed = yield* Deferred.make<void>()
        const fiber = yield* events.pendingEvents(0).pipe(
          Stream.tap(() => Deferred.succeed(replayed, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild
        )
        yield* Deferred.await(replayed)
        const third = yield* dispute()
        const streamed = yield* Fiber.join(fiber)
        assert.deepStrictEqual(
          [...streamed].map(({ cursor }) => cursor),
          [second.cursor, third.cursor]
        )
        assert.deepStrictEqual([...streamed][0]?.record, recorded[1])
        // From a later cursor, only what comes after it.
        const later = yield* events
          .pendingEvents(second.cursor)
          .pipe(Stream.take(1), Stream.runCollect)
        assert.deepStrictEqual(
          [...later].map(({ cursor }) => cursor),
          [third.cursor]
        )
      })
    )

    it.effect("follows nothing for a session once it is closed, seen closing or not", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId, decision } = yield* setup
        const events = yield* EventStore
        const close = key()
        yield* events.endSessionSubscriptions(close, sessionId)
        const refused = yield* events
          .subscribe(fresh(), {
            sessionId,
            target: { type: "decision", workstreamId, decisionId: decision.id },
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "SessionClosed", sessionId })
        // Its agent's later decision is written, and followed by nobody.
        yield* store.writeSessionEntry(key(), {
          session: { id: sessionId, turn: 2 },
          agent: "Claude",
          workstreamId,
          body: decisionBody()
        })
        assert.deepStrictEqual(yield* events.listSubscriptions(sessionId), [])
        // Closing it again ends nothing: nothing was followed since.
        assert.deepStrictEqual(
          yield* events.endSessionSubscriptions(close, sessionId),
          yield* events.endSessionSubscriptions(close, sessionId)
        )
        assert.strictEqual((yield* events.endSessionSubscriptions(key(), sessionId)).cursor, null)

        // A session closed before the Coordinator knew of it, as the Agent
        // Manager reports on connecting.
        const unseen = newSessionId()
        yield* events.endSessionSubscriptions(key(), unseen)
        yield* store.attachSession(fresh(), unseen, workstreamId)
        const late = yield* events
          .subscribe(fresh(), {
            sessionId: unseen,
            target: forge(workstreamId, pullRequest),
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.strictEqual(late._tag, "SessionClosed")
      })
    )

    it.effect("follows one item separately in each workstream a session is in", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const inA = yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        const other = (yield* store.createWorkstream(fresh(), { title: "B" })).workstream.id
        yield* store.attachSession(fresh(), sessionId, other)
        const inB = yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(other, pullRequest),
          createdBy: engineer
        })
        assert.notStrictEqual(inB.subscription.id, inA.subscription.id)
        assert.deepInclude(inB.subscription.target, { workstreamId: other })
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        yield* events.refreshForgeItem({ item, title: "T", fetchedAt: 1 }, [comment("1")])
        const named = (yield* changesAfter(head)).flatMap((change) =>
          change.type === "event" && change.record.event.type === "forge_comment_added"
            ? [change.record.event.workstreamId]
            : []
        )
        assert.deepStrictEqual(named, [workstreamId, other])
      })
    )

    it.effect(
      "ends a session's subscriptions when it becomes a checker, and never streams it",
      () =>
        Effect.gen(function* () {
          const { store, sessionId, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          const dispute = () =>
            store.writeEntry(fresh(), {
              workstreamId,
              author: engineer,
              body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
              tellAgent: true
            })
          yield* dispute()
          yield* store.detachSession(fresh(), sessionId)
          yield* store.attachStartedSession(key(), sessionId, workstreamId, "checker")
          const refused = yield* events.listSubscriptions(sessionId).pipe(Effect.flip)
          assert.deepInclude(refused, { _tag: "CheckerSubscriptionForbidden", sessionId })
          const ended = (yield* changesAfter(0)).flatMap((change) =>
            change.type === "subscription" && change.subscription.ended !== undefined
              ? [change.subscription.ended.reason]
              : []
          )
          assert.deepStrictEqual(ended, ["checker"])
          // Told no more, and what was pending for it is not streamed.
          const before = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
          yield* dispute()
          assert.deepStrictEqual(types(yield* changesAfter(before)), ["entry"])
          const other = newSessionId()
          yield* store.attachSession(fresh(), other, workstreamId)
          yield* events.subscribe(fresh(), {
            sessionId: other,
            target: { type: "decision", workstreamId, decisionId: decision.id },
            createdBy: engineer
          })
          yield* dispute()
          const [first] = yield* events.pendingEvents(0).pipe(Stream.take(1), Stream.runCollect)
          assert.strictEqual(first?.record.sessionId, other)
        })
    )

    it.effect("records each forge change once, even when a refresh is repeated", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        const reading: ForgeItemMetadata = { item, title: "T", state: "open", fetchedAt: 1 }
        const commentEvents = Effect.map(changesAfter(0), (changes) =>
          changes.flatMap((change) =>
            change.type === "event" && change.record.event.type === "forge_comment_added"
              ? [change.record.event.commentId]
              : []
          )
        )
        yield* events.refreshForgeItem(reading, [comment("1")])
        // The same refresh again, as after a lost result: nothing new.
        const again = yield* events.refreshForgeItem(reading, [comment("1")])
        assert.strictEqual(again.cursor, null)
        assert.deepStrictEqual(yield* commentEvents, ["1"])
        // The same reading with a new comment: that one only.
        yield* events.refreshForgeItem({ ...reading, fetchedAt: 2 }, [comment("1"), comment("2")])
        assert.deepStrictEqual(yield* commentEvents, ["1", "2"])
        // A state change, once, even when it is reported again.
        const merged = { ...reading, state: "merged", fetchedAt: 3 } as const
        const change = {
          type: "forge_state_changed",
          item,
          author: { provider: "github", login: "maintainer", trust: "vouched" },
          state: "merged"
        } as const
        yield* events.refreshForgeItem(merged, [change])
        const before = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        yield* events.refreshForgeItem(merged, [change])
        assert.deepStrictEqual(yield* changesAfter(before), [])
      })
    )

    it.effect("records only the item's own changes, as written forms", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        const reading: ForgeItemMetadata = { item, fetchedAt: 1 }
        const elsewhere = { ...comment("1"), item: forgeItemRefOf(`${pullRequest}0`)! }
        const exit = yield* Effect.exit(events.refreshForgeItem(reading, [elsewhere]))
        assert.isTrue(Exit.isFailure(exit))
        const unknownTrust = {
          ...comment("2"),
          author: { provider: "github", login: "x", trust: "bot" }
        } as unknown as ReturnType<typeof comment>
        const refused = yield* Effect.exit(events.refreshForgeItem(reading, [unknownTrust]))
        assert.isTrue(Exit.isFailure(refused))
        assert.deepStrictEqual(
          types(yield* changesAfter(0)).filter((type) => type === "event" || type === "forge_item"),
          []
        )
      })
    )

    it.effect("writes nothing of a decision whose subscription cannot be written", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        yield* refuseInserts("subscriptions", 0)
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        const exit = yield* Effect.exit(
          store.writeSessionEntry(key(), {
            session: { id: sessionId, turn: 2 },
            agent: "Claude",
            workstreamId,
            body: decisionBody()
          })
        )
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual((yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor, head)
        assert.strictEqual((yield* store.listEntries(workstreamId)).length, 1)
      })
    )

    it.effect("writes nothing of a dispute whose second event cannot be written", () =>
      Effect.gen(function* () {
        const { store, workstreamId, decision } = yield* setup
        const events = yield* EventStore
        const other = newSessionId()
        yield* store.attachSession(fresh(), other, workstreamId)
        yield* events.subscribe(fresh(), {
          sessionId: other,
          target: { type: "decision", workstreamId, decisionId: decision.id },
          createdBy: engineer
        })
        yield* refuseInserts("events", 1)
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        const exit = yield* Effect.exit(
          store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
            tellAgent: true
          })
        )
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual((yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor, head)
        assert.strictEqual((yield* store.listEntries(workstreamId)).length, 1)
      })
    )
  })
}
