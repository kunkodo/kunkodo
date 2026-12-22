import { Schema } from "effect"
import { AgentEvent } from "./AgentEvent.ts"
import { openEnum, unknownType } from "./Extensible.ts"
import { ForgeItemRef } from "./Forge.ts"
import { EntryId, EventId, SessionId, SubscriptionId, WorkstreamId } from "./Ids.ts"
import { couldBeForgeItem } from "./LinkRecognition.ts"
import { Timestamp } from "./Session.ts"
import { Author, maxLinkTargetLength, wellFormed } from "./Workstream.ts"

// What a session follows, and the events the Coordinator records for it
// (events-integrations 0002, 0003). Read open, as everything the Coordinator
// keeps is; written closed.

const SessionSubscriber = Schema.Struct({ type: Schema.Literal("session"), sessionId: SessionId })

/**
 * Who is told. Only a session in 5a; epic 6 adds a workflow run, which an
 * older client reads as `unknown`.
 */
export const Subscriber = Schema.Union([SessionSubscriber, unknownType(["session"])])
export type Subscriber = typeof Subscriber.Type

const DecisionTarget = Schema.Struct({
  type: Schema.Literal("decision"),
  workstreamId: WorkstreamId,
  decisionId: EntryId
})

/**
 * What is followed: a decision, for its dispute and supersede; or a forge
 * item, for its changes. Each in the workstream named, the subscriber's when
 * it subscribed (0002).
 */
const KnownTarget = Schema.Union([
  DecisionTarget,
  Schema.Struct({
    type: Schema.Literal("forge_item"),
    workstreamId: WorkstreamId,
    item: ForgeItemRef
  })
])

export const SubscriptionTarget = Schema.Union([
  KnownTarget,
  unknownType(KnownTarget.members.map((target) => target.fields.type.literal))
])
export type SubscriptionTarget = typeof SubscriptionTarget.Type

/**
 * A target as it is written: a decision by its id, or a forge item by its
 * address, which must be a pull request, issue or commit that typed links
 * recognise, or a Jira issue's at a host that may be a site the engineer
 * added. The Coordinator reads the item from it (`forgeItemRefOf`, with the
 * sites it knows), so any address of the item names the same one, and
 * refuses an address it does not read (`ForgeItemNotRecognised`).
 */
export const SubscriptionTargetInput = Schema.Union([
  DecisionTarget,
  Schema.Struct({
    type: Schema.Literal("forge_item"),
    workstreamId: WorkstreamId,
    url: Schema.NonEmptyString.check(
      wellFormed,
      Schema.isMaxLength(maxLinkTargetLength),
      Schema.makeFilter(
        (url: string) =>
          couldBeForgeItem(url) ||
          "Expected the address of a pull request, issue or commit at GitHub or a Gitea, or of a Jira issue"
      )
    )
  })
])
export type SubscriptionTargetInput = typeof SubscriptionTargetInput.Type

/**
 * Why a subscription ended: removed, its session closed, or its session
 * became a checker, which is never a subscriber. Open when read.
 */
export const knownSubscriptionEndReasons = ["removed", "session_closed", "checker"] as const
export const SubscriptionEndReason = openEnum(knownSubscriptionEndReasons)

/**
 * A subscription, as it is now. `createdBy` is who made it: the engineer, on
 * the session's behalf; the session's agent; or the agent whose decision it
 * follows, made with the decision. `ended` once it was removed, its session
 * closed or became a checker: it is kept, and an ended one is never live
 * again.
 */
export const Subscription = Schema.Struct({
  id: SubscriptionId,
  subscriber: Subscriber,
  target: SubscriptionTarget,
  createdBy: Author,
  createdAt: Timestamp,
  ended: Schema.optionalKey(Schema.Struct({ at: Timestamp, reason: SubscriptionEndReason }))
})
export type Subscription = typeof Subscription.Type

/** Why an event was not delivered. Open when read. */
export const knownUndeliveredReasons = ["session_closed"] as const
export const KnownUndeliveredReason = Schema.Literals(knownUndeliveredReasons)

const KnownDelivery = Schema.Union([
  // Recorded, and not yet handed to the session.
  Schema.Struct({ type: Schema.Literal("pending") }),
  // Handed to the session: queued behind its turn, or resuming it.
  Schema.Struct({ type: Schema.Literal("delivered"), at: Timestamp }),
  // Never handed to it, and never will be, unless the engineer dismisses it.
  Schema.Struct({
    type: Schema.Literal("undelivered"),
    at: Timestamp,
    reason: openEnum(knownUndeliveredReasons)
  }),
  // The engineer put an undelivered event away.
  Schema.Struct({ type: Schema.Literal("dismissed"), at: Timestamp, by: Author })
])

/** Where an event's delivery stands (0003). Open when read. */
export const EventDelivery = Schema.Union([
  KnownDelivery,
  unknownType(KnownDelivery.members.map((delivery) => delivery.fields.type.literal))
])
export type EventDelivery = typeof EventDelivery.Type

/**
 * An event recorded for a session, as it is now. `subscriptionId` is the
 * subscription that routed it; `sourceEntryId` the entry whose write recorded
 * it, a review or a superseding decision, so that the form that wrote it can
 * show its delivery.
 */
export const EventRecord = Schema.Struct({
  id: EventId,
  sessionId: SessionId,
  subscriptionId: Schema.optionalKey(SubscriptionId),
  sourceEntryId: Schema.optionalKey(EntryId),
  event: AgentEvent,
  createdAt: Timestamp,
  delivery: EventDelivery
})
export type EventRecord = typeof EventRecord.Type

/** What the Agent Manager reports of an event it handled. Closed. */
export const DeliveryOutcome = Schema.Union([
  Schema.Struct({ type: Schema.Literal("delivered") }),
  Schema.Struct({ type: Schema.Literal("undelivered"), reason: KnownUndeliveredReason })
])
export type DeliveryOutcome = typeof DeliveryOutcome.Type
