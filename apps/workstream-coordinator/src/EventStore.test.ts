import { assert, layer } from "@effect/vitest"
import {
  type AgentEntryInput,
  type Change,
  EnablementId,
  type EntryId,
  EventId,
  type ForgeAccount,
  forgeItemRefOf,
  makeLink,
  type MachineId,
  ManagerId,
  type PointerEntryInput,
  type SessionId,
  subscriberSession,
  SubscriptionId,
  ToolCallId,
  type WorkflowId,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Deferred, Effect, Exit, Fiber, type Schema, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { ChangeLog } from "./ChangeLog.ts"
import type { ForgeActor, ForgeComment, ForgeReading } from "./ForgeReading.ts"
import { EventStore } from "./EventStore.ts"
import { JiraSites } from "./JiraSites.ts"
import { dialects } from "./test/Dialects.ts"
import {
  enrolledMachine,
  managed,
  newSessionId,
  storesOn,
  teammate,
  workflowDefinition
} from "./test/TestStores.ts"
import { TeamStore } from "./TeamStore.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { type Idempotency, WorkstreamStore } from "./WorkstreamStore.ts"

const engineer = { type: "person", name: "Ada" } as const
const claude = { type: "agent", name: "Claude" } as const

let keys = 0
const key = () => `key-${++keys}`
const fresh = (): Idempotency => ({ scope: { client: true }, machine: null, key: key() })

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
const issueAt = (number: number) => `https://github.com/kunkodo/kunkodo/issues/${number}`
const mergedPullRequest = "https://github.com/kunkodo/kunkodo/pull/11"
const pushedCommit = `https://github.com/kunkodo/kunkodo/commit/${"a".repeat(40)}`
const item = forgeItemRefOf(pullRequest)!

/** A workstream with a session in it, and a decision of that session's. */
const setup = Effect.gen(function* () {
  const store = yield* WorkstreamStore
  const sessionId = newSessionId()
  const { workstream } = yield* store.createSessionWorkstream(managed(key()), sessionId, {
    title: "W"
  })
  const decision = yield* store.writeSessionEntry(managed(key()), {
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

/** A reading of the pull request: a first one unless `basedOn` says. */
const reading = (over: Partial<ForgeReading> = {}): ForgeReading => ({
  address: pullRequest,
  comments: [],
  fetchedAt: 1,
  basedOn: null,
  ...over
})

const commentBy = (id: string, trust: ForgeActor["trust"] = "unvouched"): ForgeComment => ({
  id,
  author: { login: "someone", trust },
  body: "A comment.",
  createdAt: 1
})

/** Someone at a forge, by an account's id. */
const by = (trust: ForgeActor["trust"], accountId = "77"): ForgeActor => ({
  login: "ghopper",
  trust,
  accountId
})

/** The events in the log after a cursor. */
const eventsAfter = (cursor: number) =>
  Effect.map(changesAfter(cursor), (changes) =>
    changes.flatMap((change) => (change.type === "event" ? [change.record.event] : []))
  )

const headOfLog = Effect.gen(function* () {
  const log = yield* ChangeLog
  return (yield* log.readPage({ limit: 1 })).headCursor
})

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

const managerId = ManagerId.make("0f".repeat(16))
let enablements = 0
const newEnablement = () =>
  EnablementId.make(`01a27717-87aa-7000-8001-${String(++enablements).padStart(12, "0")}`)

/** A workflow in the library whose versions each start as `triggers` say. */
const libraryWorkflow = Effect.fnUntraced(function* (
  ...triggers: ReadonlyArray<Schema.JsonObject>
) {
  const library = yield* WorkflowStore
  const session = { id: newSessionId(), turn: 1 }
  const name = `Workflow ${key()}`
  let workflowId: WorkflowId | undefined
  for (const [index, trigger] of triggers.entries()) {
    const { workflow } = yield* library.writeVersion(managed(key()), {
      session,
      agent: "Claude",
      definition: workflowDefinition(name, trigger),
      ...(workflowId === undefined ? {} : { versionOf: { workflowId, basedOn: index } })
    })
    workflowId = workflow.id
  }
  return workflowId!
})

const onEvents = (...kinds: ReadonlyArray<string>) => ({ type: "event", kinds })

/** Has a new workflow, enabled now, follow the workstream for the kinds. */
const enableOn = Effect.fnUntraced(function* (
  workstreamId: WorkstreamId,
  ...kinds: ReadonlyArray<string>
) {
  const events = yield* EventStore
  const enablement = {
    managerId,
    enablementId: newEnablement(),
    workflowId: yield* libraryWorkflow(onEvents(...kinds)),
    version: 1,
    workstreamId,
    createdBy: engineer
  }
  const { subscription, revision } = yield* events.subscribeWorkflow(managed(key()), {
    ...enablement,
    expectedRevision: 0
  })
  return { ...enablement, expectedRevision: revision, subscription }
})

/** The events recorded for enabled workflows after a cursor: who for, and what. */
const workflowEventsAfter = (cursor: number) =>
  Effect.map(changesAfter(cursor), (changes) =>
    changes.flatMap((change) => {
      if (change.type !== "workflow_event") return []
      const { subscriber, event } = change.record
      return subscriber.type === "workflow" ? [[subscriber.enablementId, event] as const] : []
    })
  )

/** The comments that enabled workflows were told of after a cursor. */
const workflowCommentsAfter = (cursor: number) =>
  Effect.map(workflowEventsAfter(cursor), (told) =>
    told.map(([, event]) => (event.type === "forge_comment_added" ? event.commentId : ""))
  )

/** What enabled workflows were told of after a cursor, by its kind. */
const workflowKindsAfter = (cursor: number) =>
  Effect.map(workflowEventsAfter(cursor), (told) => told.map(([, event]) => event.type))

/** The same by the item, and the comment if it is one. */
const workflowItemsAfter = (cursor: number) =>
  Effect.map(workflowEventsAfter(cursor), (told) =>
    told.map(([, event]) => [
      "item" in event ? event.item.url : "",
      event.type === "forge_comment_added" ? event.commentId : event.type
    ])
  )

const local = { type: "local" } as const

/** Has a machine of the connection's enable the workflow, once, for the workstream. */
const enableFrom = Effect.fnUntraced(function* (
  machine: MachineId | null,
  workflowId: WorkflowId,
  workstreamId: WorkstreamId,
  version = 1,
  ...replaces: ReadonlyArray<EnablementId>
) {
  const enablement = { managerId, enablementId: newEnablement(), workflowId }
  const { subscription } = yield* (yield* EventStore).subscribeWorkflow(managed(key(), machine), {
    ...enablement,
    expectedRevision: 0,
    version,
    workstreamId,
    replaces,
    createdBy: engineer
  })
  return { ...enablement, expectedRevision: 1, subscription }
})

const commitUrl = (sha: string) => `https://github.com/kunkodo/kunkodo/commit/${sha}`

const missingSubscription = SubscriptionId.make("01a27717-87aa-7000-8000-00000000ffff")
const missingEvent = EventId.make("01a27717-87aa-7000-8000-00000000fffe")

for (const [name, client] of dialects) {
  layer(storesOn(client), { buildPerTest: true })(name, (it) => {
    it.effect("subscribes a session to its own decision, with the decision's write", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        const written = yield* store.writeSessionEntry(managed(key()), {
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
        yield* store.writeSessionEntry(managed(key()), {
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
          records.map(({ subscriber }) => subscriberSession(subscriber)),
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
          subscriber: { type: "session", sessionId },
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
        yield* store.attachStartedSession(managed(key()), checker, workstreamId, "checker")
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
        const first = yield* events.subscribe(managed(key()), {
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
            .unsubscribe(managed(key()), own.id, other)
            .pipe(Effect.flip)
          assert.deepInclude(notTheirs, { _tag: "SubscriptionNotFound", subscriptionId: own.id })
          const missing = yield* events.unsubscribe(fresh(), missingSubscription).pipe(Effect.flip)
          assert.strictEqual(missing._tag, "SubscriptionNotFound")

          yield* TestClock.adjust(10)
          const removed = yield* events.unsubscribe(managed(key()), own.id, sessionId)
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
          const closed = yield* events.endSessionSubscriptions(managed(closeKey), sessionId)
          assert.deepStrictEqual(
            closed.subscriptions.map(({ id, ended }) => [id, ended?.reason]),
            [
              [back.subscription.id, "session_closed"],
              [forgeFollowed.subscription.id, "session_closed"]
            ]
          )
          assert.strictEqual(closed.cursor, forgeFollowed.cursor + 2)
          assert.deepStrictEqual(
            yield* events.endSessionSubscriptions(managed(closeKey), sessionId),
            closed
          )
          assert.deepStrictEqual(yield* events.endSessionSubscriptions(managed(key()), sessionId), {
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
            .reportDelivery(managed(key()), {
              sessionId: newSessionId(),
              eventId: first.id,
              outcome: { type: "delivered" }
            })
            .pipe(Effect.flip)
          assert.deepInclude(elsewhere, { _tag: "EventNotFound", eventId: first.id })

          yield* TestClock.adjust(3)
          const delivered = yield* events.reportDelivery(managed(key()), {
            sessionId,
            eventId: first.id,
            outcome: { type: "delivered" }
          })
          assert.deepStrictEqual(delivered.record, {
            ...first,
            delivery: { type: "delivered", at: first.createdAt + 3 }
          })
          assert.deepStrictEqual(
            yield* events.reportDelivery(managed(key()), {
              sessionId,
              eventId: first.id,
              outcome: { type: "delivered" }
            }),
            delivered
          )
          const conflict = yield* events
            .reportDelivery(managed(key()), {
              sessionId,
              eventId: first.id,
              outcome: { type: "undelivered", reason: "session_closed" }
            })
            .pipe(Effect.flip)
          assert.deepInclude(conflict, { _tag: "EventDeliveryConflict", delivery: "delivered" })

          const notYet = yield* events.dismissEvent(fresh(), second.id, engineer).pipe(Effect.flip)
          assert.deepInclude(notYet, { _tag: "EventDeliveryConflict", delivery: "pending" })
          const undelivered = yield* events.reportDelivery(managed(key()), {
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
            .reportDelivery(managed(key()), {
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
        yield* events.reportDelivery(managed(key()), {
          sessionId,
          eventId: recorded[0]!.id,
          outcome: { type: "delivered" }
        })
        // The next is written only once the replayed one is read, so it can
        // come only through the live part of the stream.
        const replayed = yield* Deferred.make<void>()
        const fiber = yield* events.pendingEvents({ machine: null }).pipe(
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
          .pendingEvents({ machine: null, afterCursor: second.cursor })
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
        yield* events.endSessionSubscriptions(managed(close), sessionId)
        const refused = yield* events
          .subscribe(fresh(), {
            sessionId,
            target: { type: "decision", workstreamId, decisionId: decision.id },
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "SessionClosed", sessionId })
        // Its agent's later decision is written, and followed by nobody.
        yield* store.writeSessionEntry(managed(key()), {
          session: { id: sessionId, turn: 2 },
          agent: "Claude",
          workstreamId,
          body: decisionBody()
        })
        assert.deepStrictEqual(yield* events.listSubscriptions(sessionId), [])
        // Closing it again ends nothing: nothing was followed since.
        assert.deepStrictEqual(
          yield* events.endSessionSubscriptions(managed(close), sessionId),
          yield* events.endSessionSubscriptions(managed(close), sessionId)
        )
        assert.strictEqual(
          (yield* events.endSessionSubscriptions(managed(key()), sessionId)).cursor,
          null
        )

        // A session closed before the Coordinator knew of it, as the Agent
        // Manager reports on connecting.
        const unseen = newSessionId()
        yield* events.endSessionSubscriptions(managed(key()), unseen)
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
        yield* events.refreshForgeItem(reading())
        yield* events.refreshForgeItem(reading({ comments: [commentBy("1")], basedOn: 1 }))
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
          yield* store.attachStartedSession(managed(key()), sessionId, workstreamId, "checker")
          const refused = yield* events.listSubscriptions(sessionId).pipe(Effect.flip)
          assert.deepInclude(refused, { _tag: "CheckerSubscriptionForbidden", sessionId })
          const [own] = (yield* changesAfter(0)).flatMap((change) =>
            change.type === "subscription" ? [change.subscription] : []
          )
          const unsubscribing = yield* events
            .unsubscribe(managed(key()), own!.id, sessionId)
            .pipe(Effect.flip)
          assert.deepInclude(unsubscribing, { _tag: "CheckerSubscriptionForbidden", sessionId })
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
          const [first] = yield* events
            .pendingEvents({ machine: null })
            .pipe(Stream.take(1), Stream.runCollect)
          assert.strictEqual(subscriberSession(first!.record.subscriber), other)
        })
    )

    it.effect(
      "keeps each reading as the item's next version, logging it only when it changes",
      () =>
        Effect.gen(function* () {
          const { sessionId, workstreamId } = yield* setup
          const events = yield* EventStore
          // Its comment "1" was made before anyone followed the item.
          yield* TestClock.adjust(1_000)
          yield* events.subscribe(fresh(), {
            sessionId,
            target: forge(workstreamId, pullRequest),
            createdBy: engineer
          })
          const head = yield* headOfLog
          // The first is the baseline: kept, and no event.
          const first = yield* events.refreshForgeItem(
            reading({ title: "T", state: { value: "open" }, comments: [commentBy("1")] })
          )
          assert.strictEqual(first.version, 1)
          assert.deepStrictEqual(yield* changesAfter(head), [
            { type: "forge_item", metadata: { item, title: "T", state: "open", fetchedAt: 1 } }
          ])
          // Read again, unchanged: a new version, nothing appended.
          const same = yield* events.refreshForgeItem(
            reading({ title: "T", state: { value: "open" }, fetchedAt: 2, basedOn: 1 })
          )
          assert.deepStrictEqual(same, { metadata: first.metadata, version: 2, cursor: null })
          // A new comment on an unchanged item: its event, and no metadata.
          const commented = yield* events.refreshForgeItem(
            reading({
              title: "T",
              state: { value: "open" },
              comments: [commentBy("1"), { ...commentBy("2"), createdAt: 2_000 }],
              fetchedAt: 3,
              basedOn: 2
            })
          )
          const after = yield* changesAfter(head + 1)
          assert.deepStrictEqual(types(after), ["event"])
          assert.strictEqual(commented.cursor, head + 2)
          assert.deepInclude((yield* eventsAfter(head))[0], {
            type: "forge_comment_added",
            workstreamId,
            commentId: "2",
            author: { provider: "github", login: "someone", trust: "unvouched" }
          })
        })
    )

    it.effect("records one event per kind that changed, by its actor or an unvouched nobody", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        yield* events.refreshForgeItem(
          reading({
            state: { value: "open" },
            head: { sha: "abc1234" },
            checks: { state: "pending" }
          })
        )
        const head = yield* headOfLog
        const maintainer = { login: "maintainer", trust: "vouched" } as const
        // A comment twice in one reading is one comment.
        yield* events.refreshForgeItem(
          reading({
            state: { value: "merged", by: maintainer },
            head: { sha: "def5678" },
            checks: { state: "success", by: { login: "ci", trust: "unvouched" } },
            comments: [commentBy("1", "engineer"), commentBy("1", "engineer")],
            fetchedAt: 2,
            basedOn: 1
          })
        )
        const nobody = { provider: "github", login: null, trust: "unvouched" } as const
        assert.deepStrictEqual(yield* eventsAfter(head), [
          // Comments first, then state, head and checks.
          {
            type: "forge_comment_added",
            workstreamId,
            item,
            author: { provider: "github", login: "someone", trust: "engineer" },
            commentId: "1",
            body: "A comment."
          },
          {
            type: "forge_state_changed",
            workstreamId,
            item,
            author: { provider: "github", ...maintainer },
            state: "merged"
          },
          { type: "forge_commits_pushed", workstreamId, item, author: nobody, headSha: "def5678" },
          {
            type: "forge_checks_changed",
            workstreamId,
            item,
            author: { provider: "github", login: "ci", trust: "unvouched" },
            headSha: "def5678",
            checks: "success"
          }
        ])
      })
    )

    for (const [provider, host, url] of [
      ["github", "github.com", pullRequest],
      ["gitea", "git.example.test:3000", "https://git.example.test:3000/acme/tools/pulls/4"],
      ["jira", "team.atlassian.net", "https://team.atlassian.net/browse/OPS-4"]
    ] as const) {
      it.effect(`names the member whose machine reported an account at ${provider}`, () =>
        Effect.gen(function* () {
          const { sessionId, workstreamId } = yield* setup
          const events = yield* EventStore
          const team = yield* TeamStore
          const grace = yield* teammate("Grace", "Laptop")
          yield* events.subscribe(fresh(), {
            sessionId,
            target: forge(workstreamId, url),
            createdBy: engineer
          })
          /** Reports as the machine that made no more reports than these, in order. */
          const report = Effect.fnUntraced(function* (
            who: Parameters<typeof team.reportForgeAccounts>[0],
            accounts: ReadonlyArray<ForgeAccount>
          ) {
            const expectedRevision = reports.get(who) ?? 0
            const { revision } = yield* team.reportForgeAccounts(who, {
              expectedRevision,
              accounts
            })
            assert.strictEqual(revision, expectedRevision + 1)
            reports.set(who, revision)
          })
          const reports = new Map<object, number>()
          const account = { provider, host, accountId: "77", login: "grace" } as const
          let version = 0
          /** The author of a comment made now, as the session is told of it. */
          const told = Effect.fnUntraced(function* (
            author: ForgeActor,
            over: Partial<ForgeReading> = {}
          ) {
            const head = yield* headOfLog
            yield* events.refreshForgeItem(
              reading({
                address: url,
                basedOn: version === 0 ? null : version,
                comments: [{ ...commentBy(`comment-${version}`), author }],
                ...over
              })
            )
            version += 1
            return (yield* eventsAfter(head)).map((event) => ("item" in event ? event.author : {}))
          })
          const outside = { provider, login: "ghopper", trust: "vouched" }
          const known = {
            provider,
            login: "ghopper",
            trust: "engineer",
            member: { id: grace.memberId, name: "Grace" }
          }

          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [outside])
          yield* report(grace, [account])
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [known])
          // Whatever the change is of, and by the account's id alone.
          assert.deepStrictEqual<unknown>(
            yield* told(by("vouched", "78"), {
              state: { value: "closed", by: by("unvouched") }
            }),
            [outside, known]
          )
          // The Coordinator's own token's account is no one's until reported.
          assert.deepStrictEqual<unknown>(yield* told(by("engineer", "1")), [
            { ...outside, trust: "engineer" }
          ])
          yield* report(local, [{ ...account, accountId: "1" }])
          const [ada] = yield* told(by("engineer", "1"))
          assert.deepInclude(ada, { trust: "engineer" })
          assert.strictEqual((ada as typeof known).member.name, "Ada")
          // The same id at another host or provider is another's.
          yield* report(grace, [{ ...account, host: "git.other.test" }])
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [outside])
          yield* report(grace, [{ ...account, provider: provider === "jira" ? "gitea" : "jira" }])
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [outside])

          // Each report is the whole of its machine's, and one of a revoked
          // machine counts no more.
          yield* report(grace, [account, { ...account, host: "git.other.test" }])
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [known])
          yield* report(grace, [])
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [outside])
          // One that was sent before those, and arrives only now, changes nothing.
          const late = yield* Effect.flip(
            team.reportForgeAccounts(grace, { expectedRevision: 0, accounts: [account] })
          )
          assert(late._tag === "ForgeAccountsRevisionConflict")
          assert.strictEqual(late.revision, reports.get(grace))
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [outside])
          yield* report(grace, [account])
          yield* team.revokeMachine(local, key(), grace.machineId)
          assert.deepStrictEqual<unknown>(yield* told(by("vouched")), [outside])
          assert.strictEqual(
            (yield* Effect.flip(report(grace, [account])))._tag,
            "TeamAccessDenied"
          )
        })
      )
    }

    it.effect("names the enabler to their own workflow where members share an account", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        const team = yield* TeamStore
        const grace = yield* teammate("Grace", "Laptop")
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: pullRequest })]
        })
        const shared = {
          provider: "github",
          host: "github.com",
          accountId: "77",
          login: "team-bot"
        } as const
        yield* team.reportForgeAccounts(grace, { expectedRevision: 0, accounts: [shared] })
        yield* team.reportForgeAccounts(local, { expectedRevision: 0, accounts: [shared] })
        const comments = onEvents("forge_comment_added")
        const hers = yield* enableFrom(
          grace.machineId,
          yield* libraryWorkflow(comments),
          workstreamId
        )
        const own = yield* enableFrom(null, yield* libraryWorkflow(comments), workstreamId)
        const head = yield* headOfLog
        yield* events.refreshForgeItem(
          reading({
            comments: [
              { ...commentBy("1"), author: { login: "bot", trust: "vouched", accountId: "77" } }
            ]
          })
        )
        assert.deepStrictEqual(
          new Map(
            (yield* workflowEventsAfter(head)).map(([enablementId, event]) => [
              enablementId,
              "item" in event ? event.author.member?.name : undefined
            ])
          ),
          new Map([
            [hers.enablementId, "Grace"],
            [own.enablementId, "Ada"]
          ])
        )
      })
    )

    it.effect("refuses a reading based on a version no longer kept, and writes nothing", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        const missing = yield* events.refreshForgeItem(reading({ basedOn: 3 })).pipe(Effect.flip)
        assert.deepInclude(missing, { _tag: "StaleForgeReading", current: null })
        yield* events.refreshForgeItem(reading({ state: { value: "open" } }))
        const closed = reading({ state: { value: "closed" }, fetchedAt: 2, basedOn: 1 })
        yield* events.refreshForgeItem(closed)
        const head = yield* headOfLog
        // The first reading, delayed and retried; the closed one, retried
        // after its result was lost; a first reading of an item kept.
        for (const late of [
          reading({ state: { value: "open" }, basedOn: 1 }),
          closed,
          reading({ state: { value: "open" } })
        ]) {
          const stale = yield* events.refreshForgeItem(late).pipe(Effect.flip)
          assert.deepInclude(stale, { _tag: "StaleForgeReading", address: pullRequest, current: 2 })
        }
        assert.strictEqual(yield* headOfLog, head)
        // Read again from the version kept: nothing new.
        const again = yield* events.refreshForgeItem({ ...closed, basedOn: 2 })
        assert.deepStrictEqual(again.metadata.state, "closed")
        assert.strictEqual(again.cursor, null)
      })
    )

    it.effect("reads the item from the address alone, and takes only closed values", () =>
      Effect.gen(function* () {
        const events = yield* EventStore
        const kept = yield* events.refreshForgeItem(
          reading({ address: `${pullRequest}/files?w=1#top` })
        )
        assert.deepStrictEqual(kept.metadata.item, item)
        const gitea = yield* events.refreshForgeItem(
          reading({ address: "https://gitea.test/a/b/pulls/2" })
        )
        assert.strictEqual(gitea.metadata.item.forge.provider, "gitea")
        const head = yield* headOfLog
        for (const bad of [
          reading({ address: "https://github.com/a/b", basedOn: 1 }),
          { ...reading({ basedOn: 1 }), state: { value: "draft" } },
          {
            ...reading({ basedOn: 1 }),
            comments: [{ ...commentBy("9"), author: { login: "x", trust: "bot" } }]
          }
        ]) {
          const refused = yield* events.refreshForgeItem(bad as ForgeReading).pipe(Effect.flip)
          assert.strictEqual(refused._tag, "StoreError")
        }
        assert.strictEqual(yield* headOfLog, head)
      })
    )

    it.effect("reads a Jira issue at atlassian.net, and at an added site only once added", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const sites = yield* JiraSites
        const cloud = "https://team.atlassian.net/jira/software/projects/OPS/issues/ops-3"
        const added = "https://jira.example.test/browse/OPS-7"
        const followed = yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, cloud),
          createdBy: engineer
        })
        assert.deepStrictEqual(
          followed.subscription.target.type === "forge_item"
            ? followed.subscription.target.item
            : undefined,
          {
            kind: "issue",
            url: "https://team.atlassian.net/browse/OPS-3",
            forge: { provider: "jira", repo: "OPS", number: 3 }
          }
        )
        // Not a site yet: no item, and nothing written.
        const head = yield* headOfLog
        const refused = yield* events
          .subscribe(fresh(), {
            sessionId,
            target: forge(workstreamId, added),
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "ForgeItemNotRecognised", url: added })
        const unread = yield* events.refreshForgeItem(reading({ address: added })).pipe(Effect.flip)
        assert.strictEqual(unread._tag, "ForgeItemNotRecognised")
        assert.strictEqual(yield* headOfLog, head)
        yield* sites.publish(["jira.example.test"])
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, added),
          createdBy: engineer
        })
        assert.sameMembers(
          [...(yield* events.followedForgeItems)],
          ["https://team.atlassian.net/browse/OPS-3", added]
        )
        yield* sites.publish([])
      })
    )

    it.effect("tells a Jira status change by its name, in a state or out of it", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const address = "https://team.atlassian.net/browse/OPS-3"
        const issue = forgeItemRefOf(address)!
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, address),
          createdBy: engineer
        })
        const first = yield* events.refreshForgeItem(
          reading({ address, state: { value: "open", status: "To Do" } })
        )
        assert.strictEqual(first.metadata.status, "To Do")
        const head = yield* headOfLog
        const lead = { login: "Lead", trust: "vouched" } as const
        yield* events.refreshForgeItem(
          reading({
            address,
            state: { value: "open", status: "In Review", by: lead },
            fetchedAt: 2,
            basedOn: 1
          })
        )
        yield* events.refreshForgeItem(
          reading({ address, state: { value: "closed", status: "Done" }, fetchedAt: 3, basedOn: 2 })
        )
        // The same status again is no change.
        const same = yield* events.refreshForgeItem(
          reading({ address, state: { value: "closed", status: "Done" }, fetchedAt: 4, basedOn: 3 })
        )
        assert.strictEqual(same.cursor, null)
        assert.deepStrictEqual(yield* eventsAfter(head), [
          {
            type: "forge_state_changed",
            workstreamId,
            item: issue,
            author: { provider: "jira", ...lead },
            state: "open",
            status: "In Review"
          },
          {
            type: "forge_state_changed",
            workstreamId,
            item: issue,
            author: { provider: "jira", login: null, trust: "unvouched" },
            state: "closed",
            status: "Done"
          }
        ])
      })
    )

    it.effect("recognises a link at an added site at its write, and never one written before", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const sites = yield* JiraSites
        const added = "https://jira.example.test/browse/OPS-7"
        const decide = store.writeSessionEntry(managed(key()), {
          session: { id: sessionId, turn: 2 },
          agent: "Claude",
          workstreamId,
          body: { ...decisionBody(), links: [makeLink({ target: added, kind: "issue" })] }
        })
        const before = yield* decide
        assert.deepStrictEqual(
          before.entry.body.type === "decision" ? before.entry.body.links : undefined,
          [{ kind: "issue", target: added }]
        )
        assert.notInclude([...(yield* events.followedForgeItems)], added)
        yield* sites.publish(["jira.example.test"])
        const after = yield* store.writeSessionEntry(managed(key()), {
          session: { id: sessionId, turn: 3 },
          agent: "Claude",
          workstreamId,
          body: { ...decisionBody(), links: [makeLink({ target: added, kind: "issue" })] }
        })
        assert.deepStrictEqual(
          after.entry.body.type === "decision" ? after.entry.body.links : undefined,
          [{ kind: "issue", target: added, forge: { provider: "jira", repo: "OPS", number: 7 } }]
        )
        const { workstream } = yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: added, kind: "issue" }), makeLink({ target: added })]
        })
        // A kind given is kept: a `url` stays a `url`.
        assert.deepStrictEqual(workstream.links, [
          { kind: "issue", target: added, forge: { provider: "jira", repo: "OPS", number: 7 } },
          { kind: "url", target: added }
        ])
        assert.include([...(yield* events.followedForgeItems)], added)
        // The decision written before the site stays as it was.
        const entries = yield* store.listEntries(workstreamId)
        const first = entries.find(({ id }) => id === before.entry.id)
        assert.deepStrictEqual(first?.body.type === "decision" ? first.body.links : undefined, [
          { kind: "issue", target: added }
        ])
        yield* sites.publish([])
      })
    )

    it.effect("keeps and polls the one item the sites read, at a write and for a pointer", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const sites = yield* JiraSites
        const giteaShaped = "https://jira.example.test/team/app/issues/1?selectedIssue=OPS-4"
        const giteaPull = "https://jira.example.test/team/app/pulls/2"
        const decide = (turn: number) =>
          store.writeSessionEntry(managed(key()), {
            session: { id: sessionId, turn },
            agent: "Claude",
            workstreamId,
            body: {
              ...decisionBody(),
              links: [makeLink({ target: giteaShaped }), makeLink({ target: giteaPull })]
            }
          })
        // A Gitea's, while the host is no site.
        const before = yield* decide(2)
        assert.deepStrictEqual(
          before.entry.body.type === "decision"
            ? before.entry.body.links.map((link) => link.forge?.provider)
            : undefined,
          ["gitea", "gitea"]
        )
        yield* sites.publish(["jira.example.test"])
        // A site's now: the issue its address names, and no pull request.
        const after = yield* decide(3)
        assert.deepStrictEqual(
          after.entry.body.type === "decision" ? after.entry.body.links : undefined,
          [
            {
              kind: "issue",
              target: giteaShaped,
              forge: { provider: "jira", repo: "OPS", number: 4 }
            },
            { kind: "pull-request", target: giteaPull }
          ]
        )
        // Each write keeps what it recognised: the first a Gitea's two, the
        // second the site's issue, and nothing it did not recognise.
        assert.sameMembers(
          [...(yield* events.followedForgeItems)].filter((url) => url.includes("jira.example")),
          [
            "https://jira.example.test/team/app/issues/1",
            "https://jira.example.test/team/app/pulls/2",
            "https://jira.example.test/browse/OPS-4"
          ]
        )
        // A pointer to a Gitea's item at the site is refused, and writes nothing.
        const head = yield* headOfLog
        const refused = yield* store
          .writeSessionPointer(managed(key()), {
            session: { id: sessionId, turn: 3 },
            agent: "Claude",
            workstreamId,
            body: {
              type: "pointer",
              turn: { id: sessionId, turn: 3 },
              action: "pull_request_opened",
              link: makeLink({ target: giteaPull }),
              toolCallId: ToolCallId.make("call_9")
            }
          })
          .pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: "ForgeItemNotRecognised", url: giteaPull })
        assert.strictEqual(yield* headOfLog, head)
        yield* sites.publish([])
      })
    )

    it.effect("tells a subscription of a comment made after it began, on a first reading too", () =>
      Effect.gen(function* () {
        const { sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* TestClock.adjust(10_000)
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        const head = yield* headOfLog
        // Replied to at 15s, read first at 20s.
        yield* TestClock.adjust(10_000)
        yield* events.refreshForgeItem(
          reading({
            state: { value: "open" },
            comments: [
              { ...commentBy("old"), createdAt: 5_000 },
              { ...commentBy("reply"), createdAt: 15_000 }
            ],
            fetchedAt: 20_000
          })
        )
        const told = (yield* eventsAfter(head)).flatMap((event) =>
          event.type === "forge_comment_added" ? [event.commentId] : []
        )
        assert.deepStrictEqual(told, ["reply"])
      })
    )

    it.effect("tells each subscription only of the comments made since it began", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        yield* events.refreshForgeItem(reading({ state: { value: "open" } }))
        yield* TestClock.adjust(10_000)
        const later = newSessionId()
        yield* store.attachSession(fresh(), later, workstreamId)
        yield* events.subscribe(fresh(), {
          sessionId: later,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        const head = yield* headOfLog
        yield* TestClock.adjust(10_000)
        yield* events.refreshForgeItem(
          reading({
            state: { value: "open" },
            comments: [
              { ...commentBy("before"), createdAt: 5_000 },
              { ...commentBy("after"), createdAt: 15_000 }
            ],
            fetchedAt: 20_000,
            basedOn: 1
          })
        )
        const told = (yield* changesAfter(head)).flatMap((change) =>
          change.type === "event" && change.record.event.type === "forge_comment_added"
            ? [[subscriberSession(change.record.subscriber), change.record.event.commentId]]
            : []
        )
        assert.deepStrictEqual(told, [
          [sessionId, "before"],
          [sessionId, "after"],
          [later, "after"]
        ])
      })
    )

    it.effect("writes nothing of a decision whose subscription cannot be written", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        yield* refuseInserts("subscriptions", 0)
        const head = (yield* (yield* ChangeLog).readPage({ limit: 1 })).headCursor
        const exit = yield* Effect.exit(
          store.writeSessionEntry(managed(key()), {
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

    it.effect(
      "tells every follower of a decision a check upended, in the check's transaction",
      () =>
        Effect.gen(function* () {
          const { store, sessionId, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          // The session's own decision, which the engineer approved.
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "approve", targets: [decision.id], text: "" }
          })
          const other = newSessionId()
          const gone = newSessionId()
          const checker = newSessionId()
          for (const follower of [other, gone]) {
            yield* store.attachSession(fresh(), follower, workstreamId)
            yield* events.subscribe(fresh(), {
              sessionId: follower,
              target: { type: "decision", workstreamId, decisionId: decision.id },
              createdBy: engineer
            })
          }
          yield* events.endSessionSubscriptions(managed(key()), gone)
          yield* store.attachStartedSession(managed(key()), checker, workstreamId, "checker")
          const check = (verdict: "holds" | "upended", turn: number) =>
            store.writeSessionCheck(managed(key()), {
              session: { id: checker, turn: 1 },
              agent: "Codex",
              workstreamId,
              body: {
                type: "check",
                checkedTurn: { id: sessionId, turn },
                results: [],
                stale: [{ decisionId: decision.id, verdict, reason: "It moved to Postgres." }],
                undeclared: ""
              }
            })
          const head = yield* headOfLog
          const held = yield* check("holds", 2)
          assert.strictEqual(held.cursor, head + 1)
          assert.deepStrictEqual(yield* eventsAfter(head), [])

          const upended = yield* check("upended", 3)
          const changes = yield* changesAfter(held.cursor)
          assert.deepStrictEqual(types(changes), ["entry", "event", "event"])
          assert.strictEqual(upended.cursor, held.cursor + 3)
          const records = changes.flatMap((change) =>
            change.type === "event" ? [change.record] : []
          )
          // The session whose turn upended it, and the other follower; never
          // one that closed.
          assert.deepStrictEqual(
            records.map(({ subscriber }) => subscriberSession(subscriber)),
            [sessionId, other]
          )
          for (const record of records) {
            assert.strictEqual(record.sourceEntryId, upended.entry.id)
            assert.deepStrictEqual(record.delivery, { type: "pending" })
            assert.deepStrictEqual(record.event, {
              type: "decision_stale",
              workstreamId,
              decisionId: decision.id,
              author: { type: "agent", name: "Codex" },
              checkId: upended.entry.id,
              turn: { id: sessionId, turn: 3 },
              reason: "It moved to Postgres."
            })
          }
        })
    )

    it.effect("has a session follow what it opened or commented on, unless it closed", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const pointer = (
          session: SessionId,
          target: string,
          action: PointerEntryInput["action"] = "commented"
        ) =>
          store.writeSessionPointer(managed(key()), {
            session: { id: session, turn: 2 },
            agent: "Claude",
            workstreamId,
            body: {
              type: "pointer",
              turn: { id: session, turn: 2 },
              action,
              link: makeLink({ target }),
              toolCallId: ToolCallId.make("call_3")
            }
          })
        const head = yield* headOfLog
        const opened = yield* pointer(sessionId, pullRequest, "pull_request_opened")
        const changes = yield* changesAfter(head)
        assert.deepStrictEqual(types(changes), ["entry", "subscription"])
        assert.strictEqual(opened.cursor, head + 2)
        // After its own decision, which it follows from the setup.
        const [, following] = yield* events.listSubscriptions(sessionId)
        assert.deepInclude(following, {
          target: { type: "forge_item", workstreamId, item },
          createdBy: claude
        })
        assert.deepInclude(opened.entry.body, {
          type: "pointer",
          action: "pull_request_opened",
          link: {
            kind: "pull-request",
            target: pullRequest,
            forge: { provider: "github", repo: "kunkodo/kunkodo", number: 8 }
          }
        })
        // Followed already: the entry is the last change.
        const commented = yield* pointer(sessionId, `${pullRequest}#issuecomment-1`)
        assert.strictEqual(commented.cursor, opened.cursor + 1)
        assert.strictEqual((yield* events.listSubscriptions(sessionId)).length, 2)

        // A merge and a push are recorded, and not followed (0004).
        const merged = yield* pointer(sessionId, mergedPullRequest, "merged")
        assert.deepStrictEqual(types(yield* changesAfter(merged.cursor - 1)), ["entry"])
        const pushed = yield* pointer(sessionId, pushedCommit, "pushed")
        assert.deepStrictEqual(types(yield* changesAfter(pushed.cursor - 1)), ["entry"])
        assert.strictEqual((yield* events.listSubscriptions(sessionId)).length, 2)

        // A closed session's pointer is kept, and follows nothing.
        const closed = newSessionId()
        yield* store.attachSession(fresh(), closed, workstreamId)
        yield* events.endSessionSubscriptions(managed(key()), closed)
        const late = yield* pointer(closed, issueAt(7), "issue_opened")
        assert.deepStrictEqual(types(yield* changesAfter(late.cursor - 1)), ["entry"])
        assert.deepStrictEqual(yield* events.listSubscriptions(closed), [])

        // Never a checker's.
        const checker = newSessionId()
        yield* store.attachStartedSession(managed(key()), checker, workstreamId, "checker")
        assert.deepInclude(yield* Effect.flip(pointer(checker, issueAt(8))), {
          _tag: "CheckerWriteForbidden"
        })

        // A caller that leaves the item out, as the RPC's decoding would
        // fill it: the store reads it from the target all the same.
        const direct = newSessionId()
        yield* store.attachSession(fresh(), direct, workstreamId)
        const bare = yield* store.writeSessionPointer(managed(key()), {
          session: { id: direct, turn: 2 },
          agent: "Claude",
          workstreamId,
          body: {
            type: "pointer",
            turn: { id: direct, turn: 2 },
            action: "issue_opened",
            link: { kind: "issue", target: `${issueAt(9)}#top` },
            toolCallId: ToolCallId.make("call_4")
          }
        })
        assert.deepInclude(bare.entry.body, {
          link: {
            kind: "issue",
            target: `${issueAt(9)}#top`,
            forge: { provider: "github", repo: "kunkodo/kunkodo", number: 9 }
          }
        })
        yield* events.endSessionSubscriptions(managed(key()), direct)

        // Each pointer's item is polled, followed or not.
        yield* events.unsubscribe(fresh(), following!.id)
        assert.deepStrictEqual(
          [...(yield* events.followedForgeItems)].toSorted(),
          [issueAt(7), issueAt(9), pullRequest, mergedPullRequest, pushedCommit].toSorted()
        )
      })
    )

    it.effect("names the items worth polling: followed, or linked from a live decision", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, `${issueAt(1)}?tab=all`),
          createdBy: engineer
        })
        // Followed from two workstreams: one item.
        const other = (yield* store.createWorkstream(fresh(), { title: "B" })).workstream.id
        yield* store.attachSession(fresh(), sessionId, other)
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(other, issueAt(1)),
          createdBy: engineer
        })
        const ended = yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(other, issueAt(5)),
          createdBy: engineer
        })
        yield* events.unsubscribe(fresh(), ended.subscription.id)
        const decide = (links: ReadonlyArray<string>, supersedes: ReadonlyArray<EntryId> = []) =>
          store.writeSessionEntry(managed(key()), {
            session: { id: sessionId, turn: 2 },
            agent: "Claude",
            workstreamId: other,
            body: {
              ...decisionBody(supersedes),
              links: links.map((target) => makeLink({ target }))
            }
          })
        const old = yield* decide([issueAt(2), "https://example.com/not/an/item"])
        yield* decide([issueAt(3), issueAt(3)], [old.entry.id])
        // A caller that leaves a link's item out, as the RPC's decoding would
        // fill it: the store reads it from the target all the same.
        const bare = yield* store.writeSessionEntry(managed(key()), {
          session: { id: sessionId, turn: 2 },
          agent: "Claude",
          workstreamId: other,
          body: { ...decisionBody(), links: [{ kind: "issue", target: issueAt(6) }] }
        })
        assert.deepInclude(bare.entry.body, {
          links: [
            {
              kind: "issue",
              target: issueAt(6),
              forge: { provider: "github", repo: "kunkodo/kunkodo", number: 6 }
            }
          ]
        })
        assert.deepStrictEqual([...(yield* events.followedForgeItems)].toSorted(), [
          issueAt(1),
          issueAt(3),
          issueAt(6)
        ])
        assert.strictEqual(yield* events.readForgeItem(issueAt(1)), null)
        const kept = yield* events.refreshForgeItem({ ...reading(), address: issueAt(1) })
        assert.deepStrictEqual(yield* events.readForgeItem(issueAt(1)), {
          metadata: kept.metadata,
          version: 1
        })
      })
    )

    it.effect("has an enabled workflow follow its workstream for its version's events", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        const workflowId = yield* libraryWorkflow(
          onEvents("forge_comment_added", "decision_disputed"),
          onEvents("forge_state_changed"),
          { type: "manual" }
        )
        const enablement = { managerId, enablementId: newEnablement(), workflowId }
        const follow = (version: number, expectedRevision: number, workstream = workstreamId) =>
          events.subscribeWorkflow(managed(key()), {
            ...enablement,
            expectedRevision,
            version,
            workstreamId: workstream,
            createdBy: engineer
          })
        yield* TestClock.adjust(5)
        const head = yield* headOfLog
        const first = yield* follow(1, 0)
        assert.deepStrictEqual(first, {
          cursor: head + 1,
          revision: 1,
          subscription: {
            id: first.subscription.id,
            subscriber: { type: "workflow", ...enablement, version: 1 },
            target: {
              type: "workstream",
              workstreamId,
              kinds: ["forge_comment_added", "decision_disputed"]
            },
            createdBy: engineer,
            createdAt: 5
          }
        })
        // As it is: it follows that already.
        assert.deepStrictEqual(yield* follow(1, 1), first)

        // Another version that events start: the same subscription.
        yield* TestClock.adjust(5)
        const second = yield* follow(2, 1)
        assert.deepStrictEqual(second, {
          cursor: head + 2,
          revision: 2,
          subscription: {
            ...first.subscription,
            subscriber: { type: "workflow", ...enablement, version: 2 },
            target: { type: "workstream", workstreamId, kinds: ["forge_state_changed"] }
          }
        })
        assert.deepInclude(yield* Effect.flip(follow(3, 2)), {
          _tag: "WorkflowFollowsNothing",
          version: 3
        })
        assert.deepInclude(yield* Effect.flip(follow(4, 2)), {
          _tag: "WorkflowNotFound",
          version: 4
        })
        // Only its Agent Manager ends it, with the workflow.
        assert.strictEqual(
          (yield* Effect.flip(events.unsubscribe(fresh(), first.subscription.id)))._tag,
          "SubscriptionNotFound"
        )
        assert.strictEqual(yield* headOfLog, head + 2)

        // Another workstream: what it followed ends.
        const { workstream } = yield* store.createWorkstream(fresh(), { title: "Other" })
        const moved = yield* follow(2, 2, workstream.id)
        assert.strictEqual(moved.revision, 3)
        const [, ended, made] = yield* changesAfter(head + 2)
        assert.deepStrictEqual(ended, {
          type: "subscription",
          subscription: { ...second.subscription, ended: { at: 10, reason: "workflow_moved" } }
        })
        assert.deepStrictEqual(made, { type: "subscription", subscription: moved.subscription })
        assert.deepInclude(moved.subscription.target, { workstreamId: workstream.id })

        // Moved to a version no event starts, it can follow again.
        const end = (reason: "workflow_disabled" | "workflow_moved", expectedRevision: number) =>
          events.endWorkflowSubscription(managed(key()), {
            ...enablement,
            expectedRevision,
            reason
          })
        const stopped = yield* end("workflow_moved", 3)
        assert.deepInclude(stopped.subscription?.ended, { reason: "workflow_moved" })
        assert.deepStrictEqual(yield* end("workflow_moved", 4), {
          revision: 5,
          subscription: null,
          cursor: null
        })
        const again = yield* follow(1, 5)
        assert.notStrictEqual(again.subscription.id, first.subscription.id)

        // Disabled, never again: nor one disabled before it was ever seen.
        assert.deepStrictEqual(yield* end("workflow_disabled", 6), {
          revision: 7,
          subscription: { ...again.subscription, ended: { at: 10, reason: "workflow_disabled" } },
          cursor: again.cursor + 1
        })
        assert.strictEqual((yield* Effect.flip(follow(1, 7)))._tag, "EnablementDisabled")
        assert.strictEqual(
          (yield* Effect.flip(end("workflow_moved", 7)))._tag,
          "EnablementDisabled"
        )
        assert.deepStrictEqual(yield* end("workflow_disabled", 6), {
          revision: 7,
          subscription: null,
          cursor: null
        })
        const unseen = { ...enablement, enablementId: newEnablement(), expectedRevision: 0 }
        assert.deepStrictEqual(
          yield* events.endWorkflowSubscription(managed(key()), {
            ...unseen,
            reason: "workflow_disabled"
          }),
          { revision: 1, subscription: null, cursor: null }
        )
        const late = yield* events
          .subscribeWorkflow(managed(key()), {
            ...unseen,
            version: 1,
            workstreamId,
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.strictEqual(late._tag, "EnablementDisabled")
      })
    )

    it.effect("lets one machine at a time enable a workflow for a workstream", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        const { machineId: laptop } = yield* teammate("Grace", "Laptop")
        const workflowId = yield* libraryWorkflow(
          onEvents("decision_disputed"),
          onEvents("decision_superseded")
        )
        const held = yield* enableFrom(null, workflowId, workstreamId)
        const head = yield* headOfLog
        const refused = yield* Effect.flip(enableFrom(laptop, workflowId, workstreamId, 2))
        assert(refused._tag === "WorkflowAlreadyEnabled")
        const ada = yield* (yield* TeamStore).actor(local)
        assert.deepStrictEqual(refused.held, [
          {
            enablementId: held.enablementId,
            holder: { member: { id: ada.id, name: "Ada" } },
            replaceable: false
          }
        ])
        assert.deepInclude(refused, { workflowId, workstreamId })
        // Nor by naming it: it is a teammate's, and enrolled.
        const named = yield* Effect.flip(
          enableFrom(laptop, workflowId, workstreamId, 1, held.enablementId)
        )
        assert.strictEqual(named._tag, "WorkflowAlreadyEnabled")
        assert.strictEqual(yield* headOfLog, head)

        // Another workstream and another workflow are apart, and the holder's
        // own goes on, to another version too.
        const { workstream } = yield* store.createWorkstream(fresh(), { title: "Other" })
        const other = yield* enableFrom(laptop, workflowId, workstream.id)
        yield* enableFrom(
          laptop,
          yield* libraryWorkflow(onEvents("decision_disputed")),
          workstreamId
        )
        const { revision } = yield* events.subscribeWorkflow(managed(key()), {
          ...held,
          version: 2,
          workstreamId,
          createdBy: engineer
        })

        // An enablement moved to the workstream is one more there too.
        const moved = yield* events
          .subscribeWorkflow(managed(key(), laptop), {
            ...other,
            version: 1,
            workstreamId,
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.strictEqual(moved._tag, "WorkflowAlreadyEnabled")

        // Once it follows nothing there, a teammate has it, on a named machine.
        yield* events.endWorkflowSubscription(managed(key()), {
          ...held,
          expectedRevision: revision,
          reason: "workflow_moved"
        })
        yield* enableFrom(laptop, workflowId, workstreamId)
        const back = yield* events
          .subscribeWorkflow(managed(key()), {
            ...held,
            expectedRevision: revision + 1,
            version: 1,
            workstreamId,
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert(back._tag === "WorkflowAlreadyEnabled")
        assert.strictEqual(back.held[0].holder.member.name, "Grace")
        assert.strictEqual(back.held[0].holder.machine, "Laptop")
      })
    )

    it.effect("has an enablement give way only to one that names it, of its machine or none", () =>
      Effect.gen(function* () {
        const { store, workstreamId, decision } = yield* setup
        const events = yield* EventStore
        const team = yield* TeamStore
        const { machineId: laptop } = yield* teammate("Grace", "Laptop")
        const workflowId = yield* libraryWorkflow(onEvents("decision_disputed"))
        /** What the refusal says of the one there. */
        const refusal = Effect.fnUntraced(function* (
          machine: MachineId | null,
          ...replaces: ReadonlyArray<EnablementId>
        ) {
          const head = yield* headOfLog
          const error = yield* Effect.flip(
            enableFrom(machine, workflowId, workstreamId, 1, ...replaces)
          )
          assert(error._tag === "WorkflowAlreadyEnabled")
          assert.strictEqual(yield* headOfLog, head)
          assert.lengthOf(error.held, 1)
          const [{ enablementId, replaceable }] = error.held
          return { enablementId, replaceable }
        })
        // What an Agent Manager left whose database was made anew.
        const orphan = yield* enableFrom(laptop, workflowId, workstreamId)
        const there = { enablementId: orphan.enablementId, replaceable: true }
        // An Agent Manager from before names none, and one can name what is gone.
        assert.deepStrictEqual(yield* refusal(laptop), there)
        assert.deepStrictEqual(yield* refusal(laptop, newEnablement()), there)
        assert.isFalse((yield* refusal(null, orphan.enablementId)).replaceable)
        yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" }
        })
        yield* TestClock.adjust(5)
        const head = yield* headOfLog
        const renewed = yield* enableFrom(laptop, workflowId, workstreamId, 1, orphan.enablementId)
        const [settled, ...changes] = yield* changesAfter(head)
        assert.deepStrictEqual(changes, [
          {
            type: "subscription",
            subscription: { ...orphan.subscription, ended: { at: 5, reason: "workflow_disabled" } }
          },
          { type: "subscription", subscription: renewed.subscription }
        ])
        // What waited for it waits for nobody now.
        assert(settled?.type === "workflow_event")
        assert.deepInclude(settled.record.subscriber, { enablementId: orphan.enablementId })
        assert.deepStrictEqual(settled.record.delivery, {
          type: "undelivered",
          at: 5,
          reason: "workflow_disabled"
        })
        // Its Agent Manager, were it back, finds it disabled.
        const late = events.subscribeWorkflow(managed(key(), laptop), {
          ...orphan,
          expectedRevision: 2,
          version: 1,
          workstreamId,
          replaces: [renewed.enablementId],
          createdBy: engineer
        })
        assert.strictEqual((yield* Effect.flip(late))._tag, "EnablementDisabled")
        assert.include(
          yield* events.endWorkflowSubscription(managed(key(), laptop), {
            ...orphan,
            reason: "workflow_disabled"
          }),
          { revision: 2, subscription: null }
        )

        // A machine that was revoked runs nothing: any other can take its place.
        yield* team.revokeMachine(local, key(), laptop)
        const left = { enablementId: renewed.enablementId, replaceable: true }
        assert.deepStrictEqual(yield* refusal(null), left)
        const taken = yield* enableFrom(null, workflowId, workstreamId, 1, renewed.enablementId)
        const [ended] = (yield* changesAfter(head)).slice(-2)
        assert(ended?.type === "subscription")
        assert.strictEqual(ended.subscription.id, renewed.subscription.id)
        assert.isDefined(ended.subscription.ended)
        assert.isUndefined(taken.subscription.ended)
      })
    )

    for (const count of [2, 3]) {
      it.effect(`has ${count} that an older database left give way together, or none`, () =>
        Effect.gen(function* () {
          const { store, workstreamId } = yield* setup
          const { machineId: laptop } = yield* teammate("Grace", "Laptop")
          const workflowId = yield* libraryWorkflow(onEvents("decision_disputed"))
          const sql = yield* SqlClient.SqlClient
          /** One that follows the workstream beside others, as could be before the rule. */
          const leave = Effect.fnUntraced(function* (machine: MachineId | null) {
            const { workstream } = yield* store.createWorkstream(fresh(), { title: "Elsewhere" })
            const { enablementId } = yield* enableFrom(machine, workflowId, workstream.id)
            yield* sql`
              UPDATE subscriptions
              SET target_key = REPLACE(target_key, ${workstream.id}, ${workstreamId}),
                  subscription_json = REPLACE(subscription_json, ${workstream.id}, ${workstreamId})
              WHERE subscriber_key = ${`workflow:${enablementId}`}
            `
            return enablementId
          })
          const left = yield* Effect.forEach(Array.from({ length: count }), () => leave(laptop))
          /** Which are replaceable, as the refusal has it, which writes nothing. */
          const refusal = Effect.fnUntraced(function* (
            machine: MachineId | null,
            ...replaces: ReadonlyArray<EnablementId>
          ) {
            const head = yield* headOfLog
            const error = yield* Effect.flip(
              enableFrom(machine, workflowId, workstreamId, 1, ...replaces)
            )
            assert(error._tag === "WorkflowAlreadyEnabled")
            assert.strictEqual(yield* headOfLog, head)
            return error.held.map(({ enablementId, replaceable }) => [enablementId, replaceable])
          })
          const all = left.map((id) => [id, true])
          assert.deepStrictEqual(yield* refusal(laptop), all)
          assert.deepStrictEqual(yield* refusal(laptop, ...left.slice(1)), all)
          assert.deepStrictEqual(yield* refusal(laptop, ...left, newEnablement()), all)
          assert.deepStrictEqual(
            yield* refusal(null, ...left),
            left.map((id) => [id, false])
          )
          // With a teammate's among them, none gives way.
          const teammates = yield* leave(null)
          assert.deepStrictEqual(yield* refusal(laptop, ...left, teammates), [
            ...all,
            [teammates, false]
          ])
          const events = yield* EventStore
          yield* events.endWorkflowSubscription(managed(key()), {
            managerId,
            enablementId: teammates,
            workflowId,
            expectedRevision: 1,
            reason: "workflow_disabled"
          })

          const renewed = yield* enableFrom(laptop, workflowId, workstreamId, 1, ...left)
          assert.deepStrictEqual(yield* refusal(laptop), [[renewed.enablementId, true]])
        })
      )
    }

    for (const reason of ["workflow_disabled", "workflow_moved"] as const) {
      it.effect(`settles what waits for a workflow as it ends as ${reason}, and nothing else`, () =>
        Effect.gen(function* () {
          const { store, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          const ending = yield* enableOn(workstreamId, "decision_disputed")
          const other = yield* enableOn(workstreamId, "decision_disputed")
          const dispute = store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" }
          })
          yield* dispute
          const [delivered] = yield* events
            .pendingEvents({ machine: null, workflows: true })
            .pipe(Stream.take(1), Stream.runCollect)
          assert.deepInclude(delivered?.record.subscriber, { enablementId: ending.enablementId })
          yield* events.reportWorkflowDelivery(managed(key()), {
            ...ending,
            eventId: delivered!.record.id,
            outcome: { type: "delivered" }
          })
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "Still." }
          })
          const head = yield* headOfLog
          const end = events.endWorkflowSubscription(managed("end"), { ...ending, reason })
          const { cursor } = yield* end
          const changes = yield* changesAfter(head)
          assert.deepStrictEqual(types(changes), ["workflow_event", "subscription"])
          assert.strictEqual(cursor, head + 2)
          assert(changes[0]?.type === "workflow_event")
          assert.deepInclude(changes[0].record.delivery, { type: "undelivered", reason })
          yield* end
          assert.strictEqual(yield* headOfLog, head + 2)
          const waiting = yield* events
            .pendingEvents({ machine: null, workflows: true })
            .pipe(Stream.take(2), Stream.runCollect)
          for (const { record } of waiting)
            assert.deepInclude(record.subscriber, { enablementId: other.enablementId })
        })
      )
    }

    it.effect("refuses a change of an enablement that comes after a later one", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: pullRequest })]
        })
        const workflowId = yield* libraryWorkflow(
          onEvents("forge_comment_added"),
          { type: "manual" },
          onEvents("forge_comment_added", "forge_state_changed")
        )
        const enablement = { managerId, enablementId: newEnablement(), workflowId }
        const follow = (version: number, expectedRevision: number, idempotencyKey = key()) =>
          events.subscribeWorkflow(managed(idempotencyKey), {
            ...enablement,
            expectedRevision,
            version,
            workstreamId,
            createdBy: engineer
          })
        yield* follow(1, 0)
        // The move to version 2 is on its way as version 3's arrives.
        const retried = key()
        const third = yield* follow(3, 1, retried)
        const head = yield* headOfLog
        const delayed = yield* events
          .endWorkflowSubscription(managed(key()), {
            ...enablement,
            expectedRevision: 1,
            reason: "workflow_moved"
          })
          .pipe(Effect.flip)
        assert.deepInclude(delayed, {
          _tag: "EnablementRevisionConflict",
          enablementId: enablement.enablementId,
          revision: 2
        })
        assert.deepInclude(yield* Effect.flip(follow(1, 1)), {
          _tag: "EnablementRevisionConflict",
          revision: 2
        })
        // Sent out of order, it waits for the one before it.
        assert.deepInclude(yield* Effect.flip(follow(1, 3)), {
          _tag: "EnablementRevisionConflict",
          revision: 2
        })
        assert.strictEqual(yield* headOfLog, head)
        assert.deepStrictEqual(yield* follow(3, 1, retried), third)
        assert.deepStrictEqual(yield* events.followedForgeItems, [pullRequest])
        // One the Coordinator has never seen has no revision yet.
        const unseen = yield* events
          .subscribeWorkflow(managed(key()), {
            ...enablement,
            enablementId: newEnablement(),
            expectedRevision: 1,
            version: 1,
            workstreamId,
            createdBy: engineer
          })
          .pipe(Effect.flip)
        assert.deepInclude(unseen, { _tag: "EnablementRevisionConflict", revision: 0 })
      })
    )

    it.effect("keeps an enablement its machine's and its workflow's, following or not", () =>
      Effect.gen(function* () {
        const { workstreamId } = yield* setup
        const events = yield* EventStore
        const enabled = yield* enableOn(workstreamId, "decision_disputed")
        const machine = yield* enrolledMachine("Laptop", managerId)
        const workflowId = yield* libraryWorkflow(onEvents("decision_disputed"))
        const others = [
          [machine, {}, "other_manager"],
          [null, { workflowId }, "other_workflow"]
        ] as const
        const refused = Effect.fnUntraced(function* (expectedRevision: number) {
          const head = yield* headOfLog
          for (const [from, over, problem] of others) {
            const change = { ...enabled, ...over, expectedRevision }
            for (const call of [
              events.subscribeWorkflow(managed(key(), from), change),
              events.endWorkflowSubscription(managed(key(), from), {
                ...change,
                reason: "workflow_disabled"
              })
            ]) {
              assert.deepInclude(yield* Effect.flip(call), { _tag: "EnablementMismatch", problem })
            }
          }
          assert.strictEqual(yield* headOfLog, head)
        })
        yield* refused(1)
        yield* events.endWorkflowSubscription(managed(key()), {
          ...enabled,
          reason: "workflow_moved"
        })
        yield* refused(2)
        // The machine's Agent Manager under another name, as with a new database.
        const renamed = yield* events.subscribeWorkflow(managed(key()), {
          ...enabled,
          managerId: ManagerId.make("another"),
          expectedRevision: 2
        })
        assert.strictEqual(renamed.revision, 3)
      })
    )

    it.effect("tells a workflow of a kind's comments only since it follows that kind", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [1, 2, 3].map((n) => makeLink({ target: issueAt(n) }))
        })
        const workflowId = yield* libraryWorkflow(
          onEvents("decision_disputed"),
          onEvents("decision_disputed", "forge_comment_added"),
          onEvents("forge_comment_added"),
          { type: "manual" }
        )
        const enablement = { managerId, enablementId: newEnablement(), workflowId }
        const follow = (version: number, expectedRevision: number) =>
          events.subscribeWorkflow(managed(key()), {
            ...enablement,
            expectedRevision,
            version,
            workstreamId,
            createdBy: engineer
          })
        const read = (address: string, ...times: ReadonlyArray<number>) =>
          events.refreshForgeItem(
            reading({
              address,
              comments: times.map((createdAt) => ({ ...commentBy(`at-${createdAt}`), createdAt }))
            })
          )
        yield* follow(1, 0)
        yield* TestClock.adjust(10)
        yield* follow(2, 1)
        let head = yield* headOfLog
        yield* read(issueAt(1), 5, 15)
        assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-15"])
        // A version that goes on following it: since it was.
        yield* TestClock.adjust(10)
        yield* follow(3, 2)
        head = yield* headOfLog
        yield* read(issueAt(2), 6, 16, 26)
        assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-16", "at-26"])
        // Not while a version that follows nothing was enabled.
        yield* events.endWorkflowSubscription(managed(key()), {
          ...enablement,
          expectedRevision: 3,
          reason: "workflow_moved"
        })
        yield* TestClock.adjust(10)
        yield* follow(3, 4)
        head = yield* headOfLog
        yield* read(issueAt(3), 17, 27, 37)
        assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-37"])
      })
    )

    it.effect(
      "tells a workflow of a decision's events in its workstream, the agent told or not",
      () =>
        Effect.gen(function* () {
          const { store, sessionId, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          const every = yield* enableOn(
            workstreamId,
            "decision_disputed",
            "decision_superseded",
            "decision_stale"
          )
          // Follows it for something else; and one follows another workstream.
          yield* enableOn(workstreamId, "forge_comment_added")
          const elsewhere = yield* store.createWorkstream(fresh(), { title: "Other" })
          yield* enableOn(elsewhere.workstream.id, "decision_disputed")

          const dispute = (tellAgent?: boolean) =>
            store.writeEntry(fresh(), {
              workstreamId,
              author: engineer,
              body: { type: "review", verdict: "dispute", targets: [decision.id], text: "Why?" },
              ...(tellAgent === undefined ? {} : { tellAgent })
            })
          let head = yield* headOfLog
          const quiet = yield* dispute()
          const [, own, ...rest] = yield* changesAfter(head)
          assert.deepStrictEqual(rest, [])
          assert.strictEqual(quiet.cursor, head + 2)
          assert.deepStrictEqual<unknown>(own, {
            type: "workflow_event",
            record: {
              id: own?.type === "workflow_event" ? own.record.id : "",
              subscriber: every.subscription.subscriber,
              subscriptionId: every.subscription.id,
              sourceEntryId: quiet.entry.id,
              event: {
                type: "decision_disputed",
                workstreamId,
                decisionId: decision.id,
                author: engineer,
                reason: "Why?"
              },
              createdAt: quiet.entry.createdAt,
              delivery: { type: "pending" }
            }
          })

          // The session that follows it only when the engineer has it told.
          head = yield* headOfLog
          yield* dispute(true)
          assert.deepStrictEqual(types(yield* changesAfter(head)), [
            "entry",
            "event",
            "workflow_event"
          ])

          // A check that finds it upended.
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "approve", targets: [decision.id], text: "" }
          })
          const checker = newSessionId()
          yield* store.attachStartedSession(managed(key()), checker, workstreamId, "checker")
          head = yield* headOfLog
          yield* store.writeSessionCheck(managed(key()), {
            session: { id: checker, turn: 1 },
            agent: "Codex",
            workstreamId,
            body: {
              type: "check",
              checkedTurn: { id: sessionId, turn: 3 },
              results: [],
              stale: [{ decisionId: decision.id, verdict: "upended", reason: "It moved." }],
              undeclared: ""
            }
          })
          assert.deepStrictEqual(types(yield* changesAfter(head)), [
            "entry",
            "event",
            "workflow_event"
          ])

          // An agent's supersede records no event for a session, nor for a
          // workflow; the engineer's does.
          head = yield* headOfLog
          const byAgent = yield* store.writeSessionEntry(managed(key()), {
            session: { id: sessionId, turn: 4 },
            agent: "Claude",
            workstreamId,
            body: decisionBody([decision.id])
          })
          assert.deepStrictEqual(yield* workflowEventsAfter(head), [])
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: decisionBody([byAgent.entry.id])
          })
          const [superseded] = yield* workflowEventsAfter(head)
          assert.deepInclude(superseded?.[1], {
            type: "decision_superseded",
            decisionId: byAgent.entry.id
          })

          // Disabled, it is told no more.
          yield* events.endWorkflowSubscription(managed(key()), {
            ...every,
            reason: "workflow_disabled"
          })
          head = yield* headOfLog
          yield* dispute()
          assert.deepStrictEqual(types(yield* changesAfter(head)), ["entry"])
        })
    )

    it.effect("tells a workflow once of each change to an item linked there", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        const { enablementId } = yield* enableOn(
          workstreamId,
          "forge_comment_added",
          "forge_state_changed"
        )
        const linking = (url: string, supersedes: ReadonlyArray<EntryId> = []) =>
          store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { ...decisionBody(supersedes), links: [makeLink({ target: url })] }
          })
        // Linked by two decisions and followed by a session: one event.
        yield* linking(pullRequest)
        yield* linking(`${pullRequest}/files`)
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, pullRequest),
          createdBy: engineer
        })
        // Followed only, by hand and through a pointer to what its agent
        // commented on; linked by the workstream itself; linked only by a
        // decision superseded since; and one another workstream links.
        yield* events.subscribe(fresh(), {
          sessionId,
          target: forge(workstreamId, issueAt(1)),
          createdBy: engineer
        })
        yield* store.writeSessionPointer(managed(key()), {
          session: { id: sessionId, turn: 1 },
          agent: "Claude",
          workstreamId,
          body: {
            type: "pointer",
            turn: { id: sessionId, turn: 1 },
            toolCallId: ToolCallId.make("call_1"),
            action: "commented",
            link: { kind: "issue", target: issueAt(5) }
          }
        })
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: issueAt(2) })]
        })
        const replaced = yield* linking(issueAt(3))
        yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: decisionBody([replaced.entry.id])
        })
        yield* store.createWorkstream(fresh(), {
          title: "Other",
          links: [makeLink({ target: issueAt(4) })]
        })
        const read = (address: string, value: "open" | "closed", basedOn: number | null) =>
          events.refreshForgeItem(
            reading({ address, state: { value }, head: { sha: "abcdef1" }, basedOn })
          )
        const all = [pullRequest, ...[1, 2, 3, 4, 5].map(issueAt)]
        for (const address of all) yield* read(address, "open", null)
        const head = yield* headOfLog
        for (const address of all) yield* read(address, "closed", 1)
        const told = yield* workflowEventsAfter(head)
        assert.deepStrictEqual(
          told.map(([id, event]) => [
            id,
            event.type,
            event.type === "forge_state_changed" ? event.item.url : "",
            event.type === "forge_state_changed" ? event.workstreamId : ""
          ]),
          [pullRequest, issueAt(2)].map((url) => [
            enablementId,
            "forge_state_changed",
            url,
            workstreamId
          ])
        )
        // The session is told of what it follows, as before.
        assert.deepStrictEqual(
          (yield* eventsAfter(head)).map((event) => ("item" in event ? event.item.url : "")),
          [pullRequest, issueAt(1), issueAt(5)]
        )
      })
    )

    it.effect(
      "tells a workflow only of comments since it follows, and since the item is there",
      () =>
        Effect.gen(function* () {
          const { store, workstreamId } = yield* setup
          const events = yield* EventStore
          const read = (address: string, times: ReadonlyArray<number>) =>
            events.refreshForgeItem(
              reading({
                address,
                comments: times.map((createdAt) => ({ ...commentBy(`at-${createdAt}`), createdAt }))
              })
            )
          const linking = (url: string, supersedes: ReadonlyArray<EntryId> = []) =>
            store.writeEntry(fresh(), {
              workstreamId,
              author: engineer,
              body: { ...decisionBody(supersedes), links: [makeLink({ target: url })] }
            })
          yield* linking(issueAt(1))
          yield* TestClock.adjust(10)
          yield* enableOn(workstreamId, "forge_comment_added")
          yield* TestClock.adjust(10)
          const first = yield* linking(issueAt(2))
          yield* store.updateWorkstream(fresh(), {
            workstreamId,
            links: [makeLink({ target: issueAt(3) })]
          })
          yield* TestClock.adjust(10)
          // The decision that replaces it links the item too: it has been there since.
          yield* linking(issueAt(2), [first.entry.id])
          // Kept as it was linked, since when it was.
          yield* store.updateWorkstream(fresh(), {
            workstreamId,
            links: [makeLink({ target: issueAt(3) }), makeLink({ target: pullRequest })]
          })
          const head = yield* headOfLog
          // Before it followed, before the item was linked, and after both.
          yield* read(issueAt(1), [5, 15])
          yield* read(issueAt(2), [15, 25])
          yield* read(issueAt(3), [16, 26])
          yield* read(pullRequest, [27, 35])
          assert.deepStrictEqual(yield* workflowCommentsAfter(head), [
            "at-15",
            "at-25",
            "at-26",
            "at-35"
          ])
        })
    )

    it.effect(
      "tells a workflow of a comment made while the item was linked, whatever links it",
      () =>
        Effect.gen(function* () {
          const { store, workstreamId } = yield* setup
          const events = yield* EventStore
          yield* enableOn(workstreamId, "forge_comment_added")
          const linkItself = (...urls: ReadonlyArray<string>) =>
            store.updateWorkstream(fresh(), {
              workstreamId,
              links: urls.map((target) => makeLink({ target }))
            })
          const decide = (url: string, supersedes: ReadonlyArray<EntryId> = []) =>
            store.writeEntry(fresh(), {
              workstreamId,
              author: engineer,
              body: { ...decisionBody(supersedes), links: [makeLink({ target: url })] }
            })
          // Linked by the workstream, then by a decision too, then by it alone.
          yield* linkItself(issueAt(1))
          yield* TestClock.adjust(10)
          yield* decide(issueAt(1))
          yield* linkItself()
          // And the other way: the decision goes, the workstream's link stays.
          const replaced = yield* decide(issueAt(2))
          yield* TestClock.adjust(10)
          yield* linkItself(issueAt(2))
          yield* decide(pullRequest, [replaced.entry.id])
          const head = yield* headOfLog
          for (const [address, createdAt] of [
            [issueAt(1), 5],
            [issueAt(2), 15]
          ] as const) {
            yield* events.refreshForgeItem(
              reading({ address, comments: [{ ...commentBy(`at-${createdAt}`), createdAt }] })
            )
          }
          assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-5", "at-15"])
        })
    )

    it.effect("tells a workflow of no comment made while nothing linked the item", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* enableOn(workstreamId, "forge_comment_added")
        const decide = (urls: ReadonlyArray<string>, supersedes: ReadonlyArray<EntryId> = []) =>
          store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: {
              ...decisionBody(supersedes),
              links: urls.map((target) => makeLink({ target }))
            }
          })
        const linkItself = (...urls: ReadonlyArray<string>) =>
          store.updateWorkstream(fresh(), {
            workstreamId,
            links: urls.map((target) => makeLink({ target }))
          })
        const first = yield* decide([issueAt(1)])
        yield* linkItself(issueAt(2))
        yield* TestClock.adjust(10)
        const second = yield* decide([], [first.entry.id])
        yield* linkItself()
        yield* TestClock.adjust(10)
        yield* decide([issueAt(1)], [second.entry.id])
        yield* linkItself(issueAt(2))
        const head = yield* headOfLog
        for (const address of [issueAt(1), issueAt(2)]) {
          yield* events.refreshForgeItem(
            reading({
              address,
              comments: [15, 25].map((createdAt) => ({
                ...commentBy(`at-${createdAt}`),
                createdAt
              }))
            })
          )
        }
        assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-25", "at-25"])
      })
    )

    it.effect("tells a workflow of what a session opened there, not of what else it acted on", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* enableOn(workstreamId, "forge_comment_added")
        yield* TestClock.adjust(10)
        const acted = [
          ["pull_request_opened", "pull-request", pullRequest],
          ["issue_opened", "issue", issueAt(1)],
          ["commented", "issue", issueAt(2)],
          ["merged", "pull-request", mergedPullRequest],
          ["pushed", "commit", pushedCommit]
        ] as const
        for (const [action, kind, target] of acted) {
          yield* store.writeSessionPointer(managed(key()), {
            session: { id: sessionId, turn: 1 },
            agent: "Claude",
            workstreamId,
            body: {
              type: "pointer",
              turn: { id: sessionId, turn: 1 },
              toolCallId: ToolCallId.make("call_1"),
              action,
              link: { kind, target }
            }
          })
        }
        // Linked since it was opened: another link that comes and goes, the
        // workstream's and a decision's, changes nothing.
        yield* TestClock.adjust(10)
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: pullRequest })]
        })
        yield* store.updateWorkstream(fresh(), { workstreamId, links: [] })
        const linking = yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: { ...decisionBody(), links: [makeLink({ target: issueAt(1) })] }
        })
        yield* store.writeEntry(fresh(), {
          workstreamId,
          author: engineer,
          body: decisionBody([linking.entry.id])
        })
        const head = yield* headOfLog
        for (const [, , address] of acted) {
          yield* events.refreshForgeItem(
            reading({
              address,
              comments: [5, 15].map((createdAt) => ({
                ...commentBy(`at-${createdAt}`),
                createdAt
              }))
            })
          )
        }
        assert.deepStrictEqual(
          (yield* workflowEventsAfter(head)).map(([, event]) =>
            event.type === "forge_comment_added" ? [event.item.url, event.commentId] : []
          ),
          [
            [pullRequest, "at-15"],
            [issueAt(1), "at-15"]
          ]
        )
      })
    )

    // One item to its forge: at github.com, over HTTPS, whatever the case of its
    // repository's letters.
    it.effect("tells a workflow once of a change to an item linked by several addresses", () =>
      Effect.gen(function* () {
        const { store, sessionId, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* enableOn(
          workstreamId,
          "forge_comment_added",
          "forge_state_changed",
          "forge_commits_pushed",
          "forge_checks_changed"
        )
        const spelled = [
          [pullRequest, "https://www.github.com/Kunkodo/kunkodo/pull/8"],
          ["https://git.example.test/a/b/pulls/2", "http://git.example.test/a/b/pulls/2"]
        ] as const
        for (const [plain, other] of spelled) {
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: {
              ...decisionBody(),
              links: [makeLink({ target: `${other}/files` }), makeLink({ target: plain })]
            }
          })
          // A session's follow keeps the address it was made with.
          yield* events.subscribe(fresh(), {
            sessionId,
            target: forge(workstreamId, plain),
            createdBy: engineer
          })
        }
        const all = spelled.flat()
        assert.sameMembers([...(yield* events.followedForgeItems)], all)
        const read = (address: string, basedOn: number | null) =>
          events.refreshForgeItem(
            reading({
              address,
              basedOn,
              state: { value: basedOn === null ? "open" : "closed" },
              head: { sha: basedOn === null ? "abcdef1" : "abcdef2" },
              checks: { state: basedOn === null ? "pending" : "success" },
              comments: basedOn === null ? [] : [commentBy("1")]
            })
          )
        for (const address of all) yield* read(address, null)
        const head = yield* headOfLog
        for (const address of all) yield* read(address, 1)
        const kinds = [
          "forge_comment_added",
          "forge_state_changed",
          "forge_commits_pushed",
          "forge_checks_changed"
        ]
        assert.deepStrictEqual(
          (yield* workflowEventsAfter(head)).map(([, event]) => event.type),
          [...kinds, ...kinds]
        )
        assert.deepStrictEqual(
          (yield* eventsAfter(head)).map((event) => event.type),
          [...kinds, ...kinds]
        )
      })
    )

    it.effect("keeps an item linked while one of its addresses takes over from another", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* enableOn(workstreamId, "forge_comment_added")
        const link = (...targets: ReadonlyArray<string>) =>
          store.updateWorkstream(fresh(), {
            workstreamId,
            links: targets.map((target) => makeLink({ target }))
          })
        yield* link("https://www.github.com/kunkodo/kunkodo/pull/8/files")
        yield* TestClock.adjust(10)
        yield* link(pullRequest)
        const polled = yield* events.followedForgeItems
        assert.lengthOf(polled, 1)
        const head = yield* headOfLog
        for (const address of polled) {
          yield* events.refreshForgeItem(
            reading({ address, comments: [{ ...commentBy("at-5"), createdAt: 5 }] })
          )
        }
        assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-5"])
        // Linked by neither, it is polled for no one.
        yield* link()
        assert.deepStrictEqual(yield* events.followedForgeItems, [])
      })
    )

    // One linked by mistake as the other, and put right: `/pull/8` and
    // `/issues/8` are two items.
    for (const [what, wrong, right] of [
      ["an issue", pullRequest, issueAt(8)],
      ["a pull request", issueAt(8), pullRequest]
    ] as const) {
      it.effect(`reads ${what} as itself once its link is put right`, () =>
        Effect.gen(function* () {
          const { store, workstreamId } = yield* setup
          const events = yield* EventStore
          yield* enableOn(
            workstreamId,
            "forge_comment_added",
            "forge_commits_pushed",
            "forge_checks_changed"
          )
          for (const targets of [[wrong], [wrong, right], [right]]) {
            yield* store.updateWorkstream(fresh(), {
              workstreamId,
              links: targets.map((target) => makeLink({ target }))
            })
          }
          // Only a pull request has a head and checks.
          const isPull = right === pullRequest
          const at = (sha: string, checks: "pending" | "success") =>
            isPull ? { head: { sha }, checks: { state: checks } } : {}
          const head = yield* headOfLog
          for (const address of yield* events.followedForgeItems) {
            // The forge has nothing at the other address.
            if (address !== right) continue
            yield* events.refreshForgeItem(reading({ address, ...at("abcdef1", "pending") }))
            yield* events.refreshForgeItem(
              reading({
                address,
                basedOn: 1,
                comments: [commentBy("1")],
                ...at("abcdef2", "success")
              })
            )
          }
          assert.deepStrictEqual(yield* workflowKindsAfter(head), [
            "forge_comment_added",
            ...(isPull ? ["forge_commits_pushed", "forge_checks_changed"] : [])
          ])
        })
      )
    }

    it.effect(
      "tells a workflow once of a change to a commit linked by its short and full sha",
      () =>
        Effect.gen(function* () {
          const { store, workstreamId } = yield* setup
          const events = yield* EventStore
          yield* enableOn(workstreamId, "forge_comment_added", "forge_checks_changed")
          const sha = "a".repeat(40)
          const both = [commitUrl("aaaaaaa"), commitUrl(sha)]
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { ...decisionBody(), links: both.map((target) => makeLink({ target })) }
          })
          const read = (address: string, basedOn: number | null) =>
            events.refreshForgeItem(
              reading({
                address,
                basedOn,
                head: { sha },
                checks: { state: basedOn === null ? "pending" : "success" },
                comments: basedOn === null ? [] : [commentBy("1")]
              })
            )
          const head = yield* headOfLog
          for (const address of both) yield* read(address, null)
          for (const address of both) yield* read(address, 1)
          assert.deepStrictEqual(yield* workflowKindsAfter(head), [
            "forge_comment_added",
            "forge_checks_changed"
          ])
        })
    )

    it.effect("has a commit linked by a short sha be the one its provider returns", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* enableOn(workstreamId, "forge_comment_added", "forge_checks_changed")
        const sha = "a".repeat(40)
        const short = commitUrl(sha.slice(0, 7))
        const decide = (urls: ReadonlyArray<string>, supersedes: ReadonlyArray<EntryId> = []) =>
          store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: {
              ...decisionBody(supersedes),
              links: urls.map((target) => makeLink({ target }))
            }
          })
        const read = (address: string, basedOn: number | null, over: Partial<ForgeReading> = {}) =>
          events.refreshForgeItem(
            reading({ address, basedOn, head: { sha }, checks: { state: "pending" }, ...over })
          )
        const first = yield* decide([short])
        yield* TestClock.adjust(10)
        yield* decide([commitUrl(sha)])
        let head = yield* headOfLog
        yield* read(short, null)
        assert.deepStrictEqual(yield* workflowItemsAfter(head), [])
        // Linked since the short one was, which is the earlier.
        yield* read(commitUrl(sha), null, { comments: [{ ...commentBy("at-5"), createdAt: 5 }] })
        assert.deepStrictEqual(yield* workflowItemsAfter(head), [[commitUrl(sha), "at-5"]])
        head = yield* headOfLog
        for (const address of [short, commitUrl(sha)]) {
          yield* read(address, 1, {
            checks: { state: "success" },
            comments: [{ ...commentBy("at-15"), createdAt: 15 }]
          })
        }
        assert.deepStrictEqual(yield* workflowItemsAfter(head), [
          [commitUrl(sha), "at-15"],
          [commitUrl(sha), "forge_checks_changed"]
        ])

        // The decision that replaces it links the short sha again: known now,
        // so linked with no break.
        const other = commitUrl("b".repeat(40))
        const alone = yield* decide([commitUrl("bbbbbbb")], [first.entry.id])
        yield* read(commitUrl("bbbbbbb"), null, { head: { sha: "b".repeat(40) } })
        yield* TestClock.adjust(10)
        yield* decide([commitUrl("bbbbbbb")], [alone.entry.id])
        head = yield* headOfLog
        yield* read(other, null, {
          head: { sha: "b".repeat(40) },
          comments: [{ ...commentBy("at-15"), createdAt: 15 }]
        })
        assert.deepStrictEqual(yield* workflowItemsAfter(head), [[other, "at-15"]])
        // Not by its first letters: a commit it is not is another item.
        yield* decide([commitUrl("ccccccc"), commitUrl("c".repeat(40))])
        yield* read(commitUrl("ccccccc"), null, { head: { sha: `ccccccc${"d".repeat(33)}` } })
        const polled = yield* events.followedForgeItems
        assert.includeMembers(
          [...polled],
          [commitUrl("c".repeat(40)), commitUrl(`ccccccc${"d".repeat(33)}`)]
        )
      })
    )

    // Milliseconds, as the forge's time is read (events-integrations 0008).
    it.effect("takes a comment of the very millisecond a link or a kind began as made since", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        const link = (...numbers: ReadonlyArray<number>) =>
          store.updateWorkstream(fresh(), {
            workstreamId,
            links: numbers.map((n) => makeLink({ target: issueAt(n) }))
          })
        yield* link(1)
        yield* TestClock.adjust(10)
        yield* enableOn(workstreamId, "forge_comment_added")
        yield* TestClock.adjust(10)
        yield* link(1, 2)
        const head = yield* headOfLog
        for (const [address, began] of [
          [issueAt(1), 10],
          [issueAt(2), 20]
        ] as const) {
          yield* events.refreshForgeItem(
            reading({
              address,
              comments: [began - 1, began].map((createdAt) => ({
                ...commentBy(`at-${createdAt}`),
                createdAt
              }))
            })
          )
        }
        assert.deepStrictEqual(yield* workflowCommentsAfter(head), ["at-10", "at-20"])
      })
    )

    it.effect("polls what a workstream itself links only for a workflow that hears of it", () =>
      Effect.gen(function* () {
        const { store, workstreamId } = yield* setup
        const events = yield* EventStore
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: `${pullRequest}#top` }), makeLink({ target: "docs/x.md" })]
        })
        yield* enableOn(workstreamId, "decision_disputed")
        assert.deepStrictEqual(yield* events.followedForgeItems, [])
        const enabled = yield* enableOn(workstreamId, "decision_disputed", "forge_checks_changed")
        assert.deepStrictEqual(yield* events.followedForgeItems, [pullRequest])
        // An edit that leaves the links alone keeps them; one that drops them does not.
        yield* store.updateWorkstream(fresh(), { workstreamId, title: "New" })
        assert.deepStrictEqual(yield* events.followedForgeItems, [pullRequest])
        yield* store.updateWorkstream(fresh(), { workstreamId, links: [] })
        assert.deepStrictEqual(yield* events.followedForgeItems, [])
        yield* store.updateWorkstream(fresh(), {
          workstreamId,
          links: [makeLink({ target: pullRequest })]
        })
        yield* events.endWorkflowSubscription(managed(key()), {
          ...enabled,
          reason: "workflow_disabled"
        })
        assert.deepStrictEqual(yield* events.followedForgeItems, [])
      })
    )

    it.effect(
      "streams a workflow's events to a reader that asks for them, and takes its report",
      () =>
        Effect.gen(function* () {
          const { store, sessionId, workstreamId, decision } = yield* setup
          const events = yield* EventStore
          const { enablementId } = yield* enableOn(workstreamId, "decision_disputed")
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
            tellAgent: true
          })
          // A session's event after it, for a stream that passes over it to end on.
          yield* store.writeEntry(fresh(), {
            workstreamId,
            author: engineer,
            body: { type: "review", verdict: "dispute", targets: [decision.id], text: "" },
            tellAgent: true
          })
          const streamed = (workflows: boolean) =>
            events.pendingEvents({ machine: null, workflows }).pipe(
              Stream.take(workflows ? 4 : 2),
              Stream.runCollect,
              Effect.map((found) => found.map(({ record }) => record.subscriber.type))
            )
          // One from before workflows does not ask for them, and could not read one.
          assert.deepStrictEqual(yield* streamed(false), ["session", "session"])
          assert.deepStrictEqual(yield* streamed(true), [
            "session",
            "workflow",
            "session",
            "workflow"
          ])

          const pending = (yield* changesAfter(0)).flatMap((change) =>
            change.type === "workflow_event" ? [change.record] : []
          )
          const [first, second] = pending
          const report = (over: object = {}) =>
            events.reportWorkflowDelivery(managed(key()), {
              managerId,
              enablementId,
              eventId: first!.id,
              outcome: { type: "delivered" },
              ...over
            })
          const unknown = yield* Effect.flip(report({ enablementId: newEnablement() }))
          assert.strictEqual(unknown._tag, "EventNotFound")
          const asSession = yield* events
            .reportDelivery(managed(key()), {
              sessionId,
              eventId: first!.id,
              outcome: { type: "delivered" }
            })
            .pipe(Effect.flip)
          assert.strictEqual(asSession._tag, "EventNotFound")

          const head = yield* headOfLog
          const delivered = yield* report()
          assert.strictEqual(delivered.record.delivery.type, "delivered")
          assert.deepStrictEqual(types(yield* changesAfter(head)), ["workflow_event"])
          assert.deepStrictEqual(yield* report(), delivered)
          const ownWrite = { type: "undelivered", reason: "own_write" } as const
          assert.strictEqual(
            (yield* Effect.flip(report({ outcome: ownWrite })))._tag,
            "EventDeliveryConflict"
          )
          // Whatever name its Agent Manager goes by now.
          const skipped = yield* report({
            managerId: ManagerId.make("another"),
            eventId: second!.id,
            outcome: ownWrite
          })
          assert.deepInclude(skipped.record.delivery, ownWrite)
          assert.deepStrictEqual(
            yield* events.pendingEvents({ machine: null, workflows: true }).pipe(
              Stream.take(2),
              Stream.runCollect,
              Effect.map((found) => found.map(({ record }) => record.subscriber.type))
            ),
            ["session", "session"]
          )
        })
    )
  })
}
