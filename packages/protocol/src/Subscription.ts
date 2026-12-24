import { Schema, SchemaGetter } from "effect"
import { AgentEvent, agentEventKinds } from "./AgentEvent.ts"
import { openEnum, unknownType } from "./Extensible.ts"
import { ForgeItemRef } from "./Forge.ts"
import {
  EnablementId,
  EntryId,
  EventId,
  ManagerId,
  SessionId,
  SubscriptionId,
  WorkflowId,
  WorkstreamId
} from "./Ids.ts"
import { couldBeForgeItem } from "./LinkRecognition.ts"
import { Timestamp } from "./Session.ts"
import { Author, maxLinkTargetLength, wellFormed, WorkflowVersionNumber } from "./Workstream.ts"

// What a session or an enabled workflow follows, and the events the
// Coordinator records for it (events-integrations 0003, workflows 0004). Read open, as everything the Coordinator
// keeps is; written closed.

const SessionSubscriber = Schema.Struct({ type: Schema.Literal("session"), sessionId: SessionId })

/**
 * A workflow the engineer enabled, at a version, on the Agent Manager that
 * enabled it and runs it.
 */
const WorkflowSubscriber = Schema.Struct({
  type: Schema.Literal("workflow"),
  managerId: ManagerId,
  enablementId: EnablementId,
  workflowId: WorkflowId,
  version: WorkflowVersionNumber
})

/** Who is told. A client from before workflows reads one as `unknown`. */
export const Subscriber = Schema.Union([
  SessionSubscriber,
  WorkflowSubscriber,
  unknownType(["session", "workflow"])
])
export type Subscriber = typeof Subscriber.Type
export type WorkflowSubscriber = typeof WorkflowSubscriber.Type

/** The session told, when the subscriber is one. */
export const subscriberSession = (subscriber: Subscriber): SessionId | undefined =>
  subscriber.type === "session" ? subscriber.sessionId : undefined

const DecisionTarget = Schema.Struct({
  type: Schema.Literal("decision"),
  workstreamId: WorkstreamId,
  decisionId: EntryId
})

/**
 * What is followed: a decision, for its dispute and supersede; a forge item,
 * for its changes; or, by an enabled workflow only, a whole workstream, for
 * the events of the kinds named on any of its decisions and linked items
 * (workflows 0004). Each in the workstream named, a session's when it
 * subscribed.
 */
const KnownTarget = Schema.Union([
  DecisionTarget,
  Schema.Struct({
    type: Schema.Literal("forge_item"),
    workstreamId: WorkstreamId,
    item: ForgeItemRef
  }),
  Schema.Struct({
    type: Schema.Literal("workstream"),
    workstreamId: WorkstreamId,
    kinds: Schema.Array(openEnum(agentEventKinds))
  })
])

export const SubscriptionTarget = Schema.Union([
  KnownTarget,
  unknownType(KnownTarget.members.map((target) => target.fields.type.literal))
])
export type SubscriptionTarget = typeof SubscriptionTarget.Type

/**
 * A session's target as it is written: a decision by its id, or a forge item by its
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
 * Why a workflow's subscription ended: the engineer disabled the workflow; or
 * moved the enablement to a version that no event starts, or to another
 * workstream (workflows 0004).
 */
export const workflowSubscriptionEndReasons = ["workflow_disabled", "workflow_moved"] as const
export const WorkflowSubscriptionEndReason = Schema.Literals(workflowSubscriptionEndReasons)
export type WorkflowSubscriptionEndReason = typeof WorkflowSubscriptionEndReason.Type

/**
 * Why a subscription ended: removed, its session closed, or its session
 * became a checker, which is never a subscriber; or a workflow's reason. Open
 * when read.
 */
export const knownSubscriptionEndReasons = [
  "removed",
  "session_closed",
  "checker",
  ...workflowSubscriptionEndReasons
] as const
export const SubscriptionEndReason = openEnum(knownSubscriptionEndReasons)

/**
 * A subscription, as it is now. `createdBy` is who made it: the engineer, on
 * the session's behalf or by enabling a workflow; the session's agent; or the
 * agent whose decision it follows, made with the decision. `ended` once it was
 * removed or its subscriber follows nothing more: it is kept, and an ended one
 * is never live again. A workflow's stays the same one when its enablement
 * moves to another version that events start, so `createdAt` does not say
 * since when it hears of a kind the version added (workflows 0009).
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

/**
 * Why an event for an enabled workflow started no run: the workflow had been
 * disabled, or its enablement moved to a version or workstream the event is
 * not for, by the time the Agent Manager read it. `own_write` covers an event
 * a run of the same workflow caused, a comment that any workflow's run posted,
 * and one of the member whose machine the workflow is enabled on.
 */
export const knownWorkflowUndeliveredReasons = [
  "workflow_disabled",
  "workflow_moved",
  "own_write"
] as const

/** Why an event was not delivered. Open when read. */
export const knownUndeliveredReasons = [
  "session_closed",
  ...knownWorkflowUndeliveredReasons
] as const

const KnownDelivery = Schema.Union([
  // Recorded, and not yet handed to the session or the workflow.
  Schema.Struct({ type: Schema.Literal("pending") }),
  // Handed to the session, queued behind its turn or resuming it; or the
  // workflow's run was durably started.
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

const eventRecordFields = {
  id: EventId,
  subscriptionId: Schema.optionalKey(SubscriptionId),
  sourceEntryId: Schema.optionalKey(EntryId),
  event: AgentEvent,
  createdAt: Timestamp,
  delivery: EventDelivery
}

/**
 * An event recorded for a subscriber, as it is now. `subscriptionId` is the
 * subscription that routed it; `sourceEntryId` the entry whose write recorded
 * it, a review or a superseding decision, so that the form that wrote it can
 * show its delivery.
 *
 * Before workflows an event was only ever a session's, named by `sessionId`
 * alone. One recorded then reads as that session's, and a session's is still
 * written with its `sessionId`, which a reader from then requires. Any other
 * subscriber's has none: that reader cannot take it, so it is a change of its
 * own (`workflow_event`) and only streamed when asked for (`Events`).
 */
export const EventRecord = Schema.Struct({
  ...eventRecordFields,
  subscriber: Schema.optionalKey(Subscriber),
  sessionId: Schema.optionalKey(SessionId)
})
  .check(
    Schema.makeFilter(({ subscriber, sessionId }) =>
      subscriber === undefined && sessionId === undefined
        ? { path: ["subscriber"], issue: "Expected who the event is for" }
        : undefined
    )
  )
  .pipe(
    Schema.decodeTo(
      Schema.toType(Schema.Struct({ ...eventRecordFields, subscriber: Subscriber })),
      {
        decode: SchemaGetter.transform(({ subscriber, sessionId, ...record }) => ({
          ...record,
          // One or the other is there, by the check above.
          subscriber: subscriber ?? { type: "session" as const, sessionId: sessionId! }
        })),
        encode: SchemaGetter.transform((record) => {
          const sessionId = subscriberSession(record.subscriber)
          return sessionId === undefined ? record : { ...record, sessionId }
        })
      }
    )
  )
export type EventRecord = typeof EventRecord.Type

/** What the Agent Manager reports of a session's event it handled. Closed. */
export const DeliveryOutcome = Schema.Union([
  Schema.Struct({ type: Schema.Literal("delivered") }),
  Schema.Struct({
    type: Schema.Literal("undelivered"),
    reason: Schema.Literal("session_closed")
  })
])
export type DeliveryOutcome = typeof DeliveryOutcome.Type

/**
 * What the Agent Manager reports of an enabled workflow's event: a run was
 * durably started, or none was and why. Closed.
 */
export const WorkflowDeliveryOutcome = Schema.Union([
  Schema.Struct({ type: Schema.Literal("delivered") }),
  Schema.Struct({
    type: Schema.Literal("undelivered"),
    reason: Schema.Literals(knownWorkflowUndeliveredReasons)
  })
])
export type WorkflowDeliveryOutcome = typeof WorkflowDeliveryOutcome.Type
