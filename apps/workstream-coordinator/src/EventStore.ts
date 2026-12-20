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
  forgeItemRefOf,
  type IdempotencyKey,
  type IdempotencyKeyReused,
  type InvalidDecisionReference,
  NotSessionWorkstream,
  SessionId,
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
import {
  forgeTargetKey,
  type KnownTarget,
  makeEventRows,
  subscribedSession,
  SubscriptionRow
} from "./EventRows.ts"
import { IdGenerator } from "./IdGenerator.ts"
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

/** A forge event as the poller finds it: the workstream is each subscription's. */
export type ForgeChange = ForgeEvent extends infer Event
  ? Event extends ForgeEvent
    ? Omit<Event, "workstreamId">
    : never
  : never

const KeptMetadata = Schema.Struct({
  metadata: ForgeItemMetadata,
  cursor: Schema.NullOr(ChangeCursor)
})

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
     * checker session never. A target it follows already answers as it is.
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
    ): Effect.Effect<WrittenSubscription, SubscriptionNotFound | IdempotencyKeyReused | StoreError>
    /** The session's live subscriptions, oldest first. */
    listSubscriptions(sessionId: SessionId): Effect.Effect<ReadonlyArray<Subscription>, StoreError>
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
     * Keeps a new reading of a forge item, and records each change found in
     * it as an event for the item's live subscribers, in one transaction. The
     * cursor is the last change's, or null when nothing changed.
     */
    refreshForgeItem(
      metadata: ForgeItemMetadata,
      changes: ReadonlyArray<ForgeChange>
    ): Effect.Effect<typeof KeptMetadata.Type, StoreError>
    /**
     * The events still pending, at the cursor that recorded each, after
     * `afterCursor`: those in the log, then each new one. Each as it is when
     * read; one no longer pending is passed over. It does not end by itself.
     */
    pendingEvents(afterCursor?: number): Stream.Stream<EventEnvelope, StoreError>
  }
>()("kunkodo/workstream-coordinator/EventStore") {
  static readonly layer = Layer.effect(
    EventStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const feed = yield* ChangeFeed
      const ids = yield* IdGenerator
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

      const findChecker = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ sessionId: SessionId }),
        execute: (sessionId) =>
          sql`SELECT session_id AS "sessionId" FROM checker_sessions WHERE session_id = ${sessionId}`
      })

      // What the session may follow (0002): a target in the workstream it is
      // in now, and never for a checker.
      const resolveTarget = Effect.fnUntraced(function* (
        sessionId: SessionId,
        target: SubscriptionTargetInput
      ) {
        if (Option.isSome(yield* findChecker(sessionId))) {
          return yield* new CheckerSubscriptionForbidden({ sessionId })
        }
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
        const item = forgeItemRefOf(target.url)
        // The payload's schema refuses an address that is not an item's.
        if (item === undefined) return yield* Effect.die(new Error("Not a forge item's address"))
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
            const live = yield* rows.findLiveOfSubscriber(sessionId)
            const ended: Array<Subscription> = []
            let cursor: number | null = null
            for (const row of live) {
              const decoded = yield* Schema.decodeUnknownEffect(SubscriptionRow)(row)
              const done = yield* rows.end(decoded, "session_closed", now)
              ended.push(done.subscription)
              cursor = done.cursor
            }
            return { subscriptions: ended, cursor }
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

      const refreshForgeItem = (metadata: ForgeItemMetadata, changes: ReadonlyArray<ForgeChange>) =>
        unkeyed(
          "refreshForgeItem",
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const kept = yield* rows.keepMetadata(metadata, now)
            let cursor = kept.cursor ?? null
            const followed = forgeTargetKey(metadata.item.url)
            for (const change of changes) {
              const last = yield* rows.notify(
                followed,
                ({ target }) =>
                  target.type === "forge_item"
                    ? { ...change, workstreamId: target.workstreamId }
                    : undefined,
                now
              )
              if (last !== undefined) cursor = last
            }
            return { metadata: kept.metadata, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.refreshForgeItem")))

      const currentPending = Effect.fnUntraced(function* (cursor: number, eventId: EventId) {
        const found = yield* rows.findEvent(eventId)
        if (Option.isNone(found) || found.value.record.delivery.type !== "pending") {
          return Option.none<EventEnvelope>()
        }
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

      return EventStore.of({
        subscribe,
        unsubscribe,
        listSubscriptions,
        endSessionSubscriptions,
        reportDelivery,
        dismissEvent,
        refreshForgeItem,
        pendingEvents
      })
    })
  )
}
