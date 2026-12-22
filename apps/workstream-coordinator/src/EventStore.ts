import {
  type Author,
  ChangeCursor,
  CheckerSubscriptionForbidden,
  type DeliveryOutcome,
  EventDeliveryConflict,
  type EventEnvelope,
  type EventId,
  EventNotFound,
  EventRecord,
  ForgeItemMetadata,
  type ForgeEvent,
  type ForgeAuthor,
  type ForgeItemRef,
  ForgeItemNotRecognised,
  forgeItemRefOf,
  type IdempotencyKey,
  type IdempotencyKeyReused,
  type InvalidDecisionReference,
  NotSessionWorkstream,
  SessionId,
  SessionClosed,
  SessionNotAttached,
  type StoreError,
  Subscription,
  type SubscriptionId,
  SubscriptionNotFound,
  type SubscriptionTargetInput,
  WorkstreamId
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange } from "./ChangeLog.ts"
import { type KnownTarget, makeEventRows, subscribedSession, SubscriptionRow } from "./EventRows.ts"
import { type ForgeActor, ForgeReading, StaleForgeReading } from "./ForgeReading.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { JiraSites } from "./JiraSites.ts"
import { type Idempotency, makeWrites } from "./Keyed.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

/** A subscription as written, and the cursor of its last change. */
export const WrittenSubscription = Schema.Struct({
  subscription: Subscription,
  cursor: ChangeCursor
})
export type WrittenSubscription = typeof WrittenSubscription.Type

export const WrittenEvent = Schema.Struct({ record: EventRecord, cursor: ChangeCursor })
export type WrittenEvent = typeof WrittenEvent.Type

export const EndedSubscriptions = Schema.Struct({
  subscriptions: Schema.Array(Subscription),
  cursor: Schema.NullOr(ChangeCursor)
})
export type EndedSubscriptions = typeof EndedSubscriptions.Type

/** A reading kept: the item's metadata, its new version, and the last change, if any. */
const KeptReading = Schema.Struct({
  metadata: ForgeItemMetadata,
  version: Schema.Int,
  cursor: Schema.NullOr(ChangeCursor)
})

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/**
 * What sessions follow and the events recorded for them
 * (events-integrations 0002, 0003), and what the Coordinator last read of
 * each forge item (0004). Writes as `WorkstreamStore` does: each in a
 * transaction of its own, its changes in the one log, its idempotency key
 * checked first. The events a review or a superseding decision records, and
 * the subscription a session's decision makes, are written by
 * `WorkstreamStore` with that entry.
 */
export class EventStore extends Context.Service<
  EventStore,
  {
    /**
     * Has the session follow the target, in the workstream it is in now. A
     * checker session never, nor one that closed. A target it follows already
     * answers as it is.
     */
    subscribe(
      idempotency: Idempotency,
      input: {
        readonly sessionId: SessionId
        readonly target: SubscriptionTargetInput
        readonly createdBy: Author
      }
    ): Effect.Effect<
      WrittenSubscription,
      | CheckerSubscriptionForbidden
      | ForgeItemNotRecognised
      | SessionClosed
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidDecisionReference
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * Ends a subscription; with `sessionId`, only one of that session's. One
     * ended already answers as it is.
     */
    unsubscribe(
      idempotency: Idempotency,
      subscriptionId: SubscriptionId,
      sessionId?: SessionId
    ): Effect.Effect<
      WrittenSubscription,
      CheckerSubscriptionForbidden | SubscriptionNotFound | IdempotencyKeyReused | StoreError
    >
    /** The session's live subscriptions, oldest first. */
    listSubscriptions(
      sessionId: SessionId
    ): Effect.Effect<ReadonlyArray<Subscription>, CheckerSubscriptionForbidden | StoreError>
    /** Ends every live subscription of a session that closed. */
    endSessionSubscriptions(
      key: IdempotencyKey,
      sessionId: SessionId
    ): Effect.Effect<EndedSubscriptions, IdempotencyKeyReused | StoreError>
    /** The Agent Manager's report of an event for the session. */
    reportDelivery(
      key: IdempotencyKey,
      input: {
        readonly sessionId: SessionId
        readonly eventId: EventId
        readonly outcome: DeliveryOutcome
      }
    ): Effect.Effect<
      WrittenEvent,
      EventNotFound | EventDeliveryConflict | IdempotencyKeyReused | StoreError
    >
    /** The engineer puts away an event that was not delivered. */
    dismissEvent(
      idempotency: Idempotency,
      eventId: EventId,
      by: Author
    ): Effect.Effect<
      WrittenEvent,
      EventNotFound | EventDeliveryConflict | IdempotencyKeyReused | StoreError
    >
    /**
     * Keeps a reading of a forge item as its next version, and records each
     * change from the reading kept before it as an event for the item's live
     * subscribers, in one transaction (0008). A reading based on another
     * version is refused, and writes nothing, as is one at an address that
     * is no longer an item's, a Jira site's whose token was removed. The
     * cursor is the last change's, or null when nothing changed.
     */
    refreshForgeItem(
      reading: ForgeReading
    ): Effect.Effect<
      typeof KeptReading.Type,
      StaleForgeReading | ForgeItemNotRecognised | StoreError
    >
    /**
     * The events still pending, at the cursor that recorded each, after
     * `afterCursor`: those in the log, then each new one. Each as it is when
     * read; one no longer pending is passed over. It does not end by itself.
     */
    pendingEvents(afterCursor?: number): Stream.Stream<EventEnvelope, StoreError>
    /**
     * What is kept of a forge item, by its address as `forgeItemRefOf` writes
     * it, and the version of the reading kept: what a poller bases its next
     * reading on. None before its first reading.
     */
    readForgeItem(
      url: string
    ): Effect.Effect<
      { readonly metadata: ForgeItemMetadata; readonly version: number } | null,
      StoreError
    >
    /**
     * The addresses of the forge items worth polling (0004): those a live
     * subscription follows, those linked from a decision that is not
     * superseded, and those a pointer links (evidence-pointers-jira 0004),
     * each once, in no set order.
     */
    readonly followedForgeItems: Effect.Effect<ReadonlyArray<string>, StoreError>
  }
>()("kunkodo/workstream-coordinator/EventStore") {
  static readonly layer = Layer.effect(
    EventStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const feed = yield* ChangeFeed
      const ids = yield* IdGenerator
      const jiraSites = yield* JiraSites
      const { keyed, unkeyed } = makeWrites("EventStore", sql, feed)
      const rows = makeEventRows(sql, makeAppendChange(sql), ids)

      const findAttachment = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ workstreamId: WorkstreamId }),
        execute: (sessionId) =>
          sql`
            SELECT workstream_id AS "workstreamId" FROM session_attachments
            WHERE session_id = ${sessionId}
          `
      })

      // What the session may follow (0002): a target in the workstream it is
      // in now, and never for a checker or a closed session.
      const resolveTarget = Effect.fnUntraced(function* (
        sessionId: SessionId,
        target: SubscriptionTargetInput
      ) {
        if (yield* rows.isChecker(sessionId)) {
          return yield* new CheckerSubscriptionForbidden({ sessionId })
        }
        if (yield* rows.isClosed(sessionId)) return yield* new SessionClosed({ sessionId })
        const current = yield* findAttachment(sessionId)
        if (Option.isNone(current)) return yield* new SessionNotAttached({ sessionId })
        if (current.value.workstreamId !== target.workstreamId) {
          return yield* new NotSessionWorkstream({
            sessionId,
            workstreamId: target.workstreamId,
            current: current.value.workstreamId
          })
        }
        if (target.type === "decision") {
          yield* rows.requireDecision(target.workstreamId, target.decisionId)
          return target satisfies KnownTarget
        }
        // Read with the Jira sites known now (evidence-pointers-jira 0013).
        const item = forgeItemRefOf(target.url, yield* jiraSites.current)
        if (item === undefined) return yield* new ForgeItemNotRecognised({ url: target.url })
        return { type: "forge_item", workstreamId: target.workstreamId, item } as const
      })

      const subscribe = (
        idempotency: Idempotency,
        input: {
          readonly sessionId: SessionId
          readonly target: SubscriptionTargetInput
          readonly createdBy: Author
        }
      ) =>
        keyed(
          "Subscribe",
          WrittenSubscription,
          idempotency,
          Effect.gen(function* () {
            const target = yield* resolveTarget(input.sessionId, input.target)
            const now = yield* Clock.currentTimeMillis
            return yield* rows.subscribe(input.sessionId, target, input.createdBy, now)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.Subscribe")))

      const unsubscribe = (
        idempotency: Idempotency,
        subscriptionId: SubscriptionId,
        sessionId?: SessionId
      ) =>
        keyed(
          "Unsubscribe",
          WrittenSubscription,
          idempotency,
          Effect.gen(function* () {
            if (sessionId !== undefined && (yield* rows.isChecker(sessionId))) {
              return yield* new CheckerSubscriptionForbidden({ sessionId })
            }
            const found = yield* rows.findSubscription(subscriptionId)
            if (
              Option.isNone(found) ||
              (sessionId !== undefined && subscribedSession(found.value.subscription) !== sessionId)
            ) {
              return yield* new SubscriptionNotFound({ subscriptionId })
            }
            return yield* rows.end(found.value, "removed", yield* Clock.currentTimeMillis)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.Unsubscribe")))

      const listSubscriptions = Effect.fn("EventStore.listSubscriptions")(
        function* (sessionId: SessionId) {
          if (yield* rows.isChecker(sessionId)) {
            return yield* new CheckerSubscriptionForbidden({ sessionId })
          }
          const found = yield* rows.findLiveOfSubscriber(sessionId)
          const read = yield* readableRows("Subscription", SubscriptionRow)(found)
          return read.map(({ subscription }) => subscription)
        },
        Effect.catchTags(storeFailures("EventStore.listSubscriptions"))
      )

      const endSessionSubscriptions = (key: IdempotencyKey, sessionId: SessionId) =>
        keyed(
          "EndSessionSubscriptions",
          EndedSubscriptions,
          { scope: { session: sessionId }, key },
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            // Kept, so that it follows nothing again: the Agent Manager may
            // report a session the Coordinator has never seen.
            yield* rows.recordClosure(sessionId, now)
            return yield* rows.endAllOf(sessionId, "session_closed", now)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.EndSessionSubscriptions")))

      const requireEvent = Effect.fnUntraced(function* (eventId: EventId, sessionId?: SessionId) {
        const found = yield* rows.findEvent(eventId)
        if (
          Option.isNone(found) ||
          (sessionId !== undefined && found.value.record.sessionId !== sessionId)
        ) {
          return yield* new EventNotFound({ eventId })
        }
        return found.value
      })

      const reportDelivery = (
        key: IdempotencyKey,
        input: {
          readonly sessionId: SessionId
          readonly eventId: EventId
          readonly outcome: DeliveryOutcome
        }
      ) =>
        keyed(
          "ReportEventDelivery",
          WrittenEvent,
          { scope: { session: input.sessionId }, key },
          Effect.gen(function* () {
            const row = yield* requireEvent(input.eventId, input.sessionId)
            const { delivery } = row.record
            const { outcome } = input
            if (delivery.type === "pending") {
              const at = yield* Clock.currentTimeMillis
              return yield* rows.setDelivery(
                row,
                outcome.type === "delivered"
                  ? { type: "delivered", at }
                  : { type: "undelivered", at, reason: outcome.reason },
                at
              )
            }
            // The same report again, as after a lost answer: as it is.
            const same =
              delivery.type === outcome.type &&
              (delivery.type !== "undelivered" ||
                (outcome.type === "undelivered" && delivery.reason === outcome.reason))
            if (same) return row
            return yield* new EventDeliveryConflict({
              eventId: input.eventId,
              delivery: delivery.type
            })
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.ReportEventDelivery")))

      const dismissEvent = (idempotency: Idempotency, eventId: EventId, by: Author) =>
        keyed(
          "DismissEvent",
          WrittenEvent,
          idempotency,
          Effect.gen(function* () {
            const row = yield* requireEvent(eventId)
            const { delivery } = row.record
            if (delivery.type === "dismissed") return row
            if (delivery.type !== "undelivered") {
              return yield* new EventDeliveryConflict({ eventId, delivery: delivery.type })
            }
            const at = yield* Clock.currentTimeMillis
            return yield* rows.setDelivery(row, { type: "dismissed", at, by }, at)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.DismissEvent")))

      /**
       * The changes a reading shows against the one kept before it: one per
       * state, head or checks that changed, each by its actor or, where the
       * forge names none, an unvouched nobody (0005); and one per comment not
       * seen before, with when it was made. A first reading is the baseline
       * for state, head and checks, which have no time of their own: what an
       * item was before it was read is not news. Comments have one, and are
       * routed by it, on a first reading too.
       */
      const changesOf = Effect.fnUntraced(function* (
        reading: ForgeReading,
        item: ForgeItemRef,
        before: ForgeItemMetadata | undefined
      ) {
        const provider = item.forge.provider
        const author = (actor: ForgeActor | undefined): ForgeAuthor =>
          actor === undefined
            ? { provider, login: null, trust: "unvouched" }
            : { provider, ...actor }
        const changes: Array<{
          readonly change: DistributiveOmit<ForgeEvent, "workstreamId">
          readonly madeAt?: number
        }> = []
        for (const comment of reading.comments) {
          if (!(yield* rows.firstSeenComment(item.url, comment.id))) continue
          changes.push({
            madeAt: comment.createdAt,
            change: {
              type: "forge_comment_added",
              item,
              author: author(comment.author),
              commentId: comment.id,
              ...(comment.url === undefined ? {} : { commentUrl: comment.url }),
              body: comment.body
            }
          })
        }
        if (before === undefined) return changes
        const { state, head, checks } = reading
        // A Jira issue's status can change in its state: that too.
        if (
          state !== undefined &&
          (state.value !== before.state ||
            (state.status !== undefined && state.status !== before.status))
        ) {
          changes.push({
            change: {
              type: "forge_state_changed",
              item,
              author: author(state.by),
              state: state.value,
              ...(state.status === undefined ? {} : { status: state.status })
            }
          })
        }
        if (head !== undefined && head.sha !== before.headSha) {
          changes.push({
            change: {
              type: "forge_commits_pushed",
              item,
              author: author(head.by),
              headSha: head.sha
            }
          })
        }
        if (
          checks !== undefined &&
          (checks.state !== before.checks || head?.sha !== before.headSha)
        ) {
          changes.push({
            change: {
              type: "forge_checks_changed",
              item,
              author: author(checks.by),
              ...(head === undefined ? {} : { headSha: head.sha }),
              checks: checks.state
            }
          })
        }
        return changes
      })

      const refreshForgeItem = (input: ForgeReading) =>
        unkeyed(
          "refreshForgeItem",
          Effect.gen(function* () {
            // Closed, as the poller must hand it over.
            const reading = yield* Schema.decodeUnknownEffect(ForgeReading)(input)
            const item = forgeItemRefOf(reading.address, yield* jiraSites.current)
            if (item === undefined)
              return yield* new ForgeItemNotRecognised({ url: reading.address })
            const found = Option.getOrUndefined(yield* rows.findItem(item.url))
            const current = found?.version ?? null
            if (reading.basedOn !== current) {
              return yield* new StaleForgeReading({ address: item.url, current })
            }
            const now = yield* Clock.currentTimeMillis
            const changes = yield* changesOf(reading, item, found?.metadata)
            const kept = yield* rows.keepItem(
              {
                item,
                ...(reading.title === undefined ? {} : { title: reading.title }),
                ...(reading.state === undefined ? {} : { state: reading.state.value }),
                ...(reading.state?.status === undefined ? {} : { status: reading.state.status }),
                ...(reading.head === undefined ? {} : { headSha: reading.head.sha }),
                ...(reading.checks === undefined ? {} : { checks: reading.checks.state }),
                fetchedAt: reading.fetchedAt
              },
              found,
              now
            )
            let cursor = kept.cursor ?? null
            const followers = yield* rows.findLiveOfItem(item.url)
            for (const { change, madeAt } of changes) {
              for (const { subscription } of followers) {
                const sessionId = subscribedSession(subscription)
                if (sessionId === undefined || subscription.target.type !== "forge_item") continue
                // A comment made before the subscription began is not its news.
                if (madeAt !== undefined && madeAt < subscription.createdAt) continue
                const event: ForgeEvent = {
                  ...change,
                  workstreamId: subscription.target.workstreamId
                }
                const recorded = yield* rows.recordEvent(
                  { sessionId, subscriptionId: subscription.id, event },
                  now
                )
                cursor = recorded.cursor
              }
            }
            return { metadata: kept.metadata, version: kept.version, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.refreshForgeItem")))

      const currentPending = Effect.fnUntraced(function* (cursor: number, eventId: EventId) {
        const found = yield* rows.findEvent(eventId)
        if (Option.isNone(found) || found.value.record.delivery.type !== "pending") {
          return Option.none<EventEnvelope>()
        }
        // A session that became a checker is never told (0003).
        if (yield* rows.isChecker(found.value.record.sessionId)) return Option.none<EventEnvelope>()
        return Option.some({ cursor, record: found.value.record })
      })

      const pendingEvents = (afterCursor = 0) =>
        feed.subscribe(afterCursor).pipe(
          Stream.mapEffect(({ cursor, change }) =>
            change.type === "event" && change.record.delivery.type === "pending"
              ? currentPending(cursor, change.record.id).pipe(
                  Effect.catchTags(storeFailures("EventStore.pendingEvents"))
                )
              : Effect.succeed(Option.none<EventEnvelope>())
          ),
          Stream.filter(Option.isSome),
          Stream.map((found) => found.value)
        )

      const readForgeItem = Effect.fn("EventStore.readForgeItem")(
        function* (url: string) {
          const found = yield* rows.findItem(url)
          return Option.isNone(found)
            ? null
            : { metadata: found.value.metadata, version: found.value.version }
        },
        Effect.catchTags(storeFailures("EventStore.readForgeItem"))
      )

      // The items kept with each entry's write (`keepLinks`): no entry is
      // decoded.
      const followedForgeItems = Effect.gen(function* () {
        const followed = new Set(yield* rows.findFollowedItemUrls)
        for (const url of yield* rows.findLinkedItemUrls) followed.add(url)
        return [...followed]
      }).pipe(
        Effect.catchTags(storeFailures("EventStore.followedForgeItems")),
        Effect.withSpan("EventStore.followedForgeItems")
      )

      return EventStore.of({
        subscribe,
        unsubscribe,
        listSubscriptions,
        endSessionSubscriptions,
        reportDelivery,
        dismissEvent,
        refreshForgeItem,
        pendingEvents,
        readForgeItem,
        followedForgeItems
      })
    })
  )
}
