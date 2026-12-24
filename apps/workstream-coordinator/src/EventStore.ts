import {
  type AgentEventKind,
  agentEventKinds,
  ChangeCursor,
  canonicalItemUrl,
  CheckerSubscriptionForbidden,
  type DeliveryOutcome,
  EnablementDisabled,
  type EnablementId,
  type EnablementMismatch,
  EnablementRevisionConflict,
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
  type IdempotencyKeyReused,
  integrationKeyOf,
  type InvalidDecisionReference,
  type ManagerId,
  type NamedMember,
  NotSessionWorkstream,
  SessionId,
  SessionClosed,
  SessionNotAttached,
  type SessionNotOnMachine,
  type StoreError,
  Subscription,
  type SubscriptionId,
  SubscriptionNotFound,
  subscriberSession,
  type SubscriptionTargetInput,
  WorkflowAlreadyEnabled,
  type WorkflowDeliveryOutcome,
  WorkflowFollowsNothing,
  type WorkflowId,
  type WorkflowNotFound,
  type WorkflowSubscriptionEndReason,
  WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange } from "./ChangeLog.ts"
import { type EventRow, type KnownTarget, makeEventRows, SubscriptionRow } from "./EventRows.ts"
import { type ForgeActor, ForgeReading, StaleForgeReading } from "./ForgeReading.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { JiraSites } from "./JiraSites.ts"
import {
  type Idempotency,
  makeWrites,
  type ManagerWrite,
  resolveAuthor,
  type WriteAuthor
} from "./Keyed.ts"
import { makeSessionMachines, type OwningMachine } from "./SessionMachines.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"
import { makeTeamRows } from "./TeamRows.ts"
import { type Enablement, makeWorkflowRows } from "./WorkflowRows.ts"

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

/** What an enablement follows, and its revision, after a change of it. */
export const WrittenWorkflowSubscription = Schema.Struct({
  subscription: Subscription,
  revision: Schema.Natural,
  cursor: ChangeCursor
})
export type WrittenWorkflowSubscription = typeof WrittenWorkflowSubscription.Type

export const EndedWorkflowSubscription = Schema.Struct({
  revision: Schema.Natural,
  subscription: Schema.NullOr(Subscription),
  cursor: Schema.NullOr(ChangeCursor)
})
export type EndedWorkflowSubscription = typeof EndedWorkflowSubscription.Type

/** Who changes what an enablement follows, and the revision they last had. */
interface EnablementChange {
  readonly managerId: ManagerId
  readonly enablementId: EnablementId
  readonly workflowId: WorkflowId
  readonly expectedRevision: number
}

type EnablementChangeError =
  | EnablementDisabled
  | EnablementMismatch
  | EnablementRevisionConflict
  | IdempotencyKeyReused
  | StoreError

/** A reading kept: the item's metadata, its new version, and the last change, if any. */
const KeptReading = Schema.Struct({
  metadata: ForgeItemMetadata,
  version: Schema.Int,
  cursor: Schema.NullOr(ChangeCursor)
})

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/**
 * What sessions and enabled workflows follow and the events recorded for them
 * (events-integrations 0003, workflows 0004), and what the Coordinator last read of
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
     * answers as it is. For a member, or for an Agent Manager, whose machine's
     * the session has to be.
     */
    subscribe(
      from: Idempotency | ManagerWrite,
      input: {
        readonly sessionId: SessionId
        readonly target: SubscriptionTargetInput
        readonly createdBy: WriteAuthor
      }
    ): Effect.Effect<
      WrittenSubscription,
      | CheckerSubscriptionForbidden
      | ForgeItemNotRecognised
      | SessionClosed
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidDecisionReference
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * Ends a session's subscription; with `sessionId`, only one of that
     * session's. One ended already answers as it is. An enabled workflow's is
     * not found here: it ends with `endWorkflowSubscription`.
     */
    unsubscribe(
      from: Idempotency | ManagerWrite,
      subscriptionId: SubscriptionId,
      sessionId?: SessionId
    ): Effect.Effect<
      WrittenSubscription,
      | CheckerSubscriptionForbidden
      | SubscriptionNotFound
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
    /** The session's live subscriptions, oldest first. */
    listSubscriptions(
      sessionId: SessionId
    ): Effect.Effect<ReadonlyArray<Subscription>, CheckerSubscriptionForbidden | StoreError>
    /** Ends every live subscription of a session that closed. */
    endSessionSubscriptions(
      from: ManagerWrite,
      sessionId: SessionId
    ): Effect.Effect<EndedSubscriptions, SessionNotOnMachine | IdempotencyKeyReused | StoreError>
    /** The Agent Manager's report of an event for the session. */
    reportDelivery(
      from: ManagerWrite,
      input: {
        readonly sessionId: SessionId
        readonly eventId: EventId
        readonly outcome: DeliveryOutcome
      }
    ): Effect.Effect<
      WrittenEvent,
      | SessionNotOnMachine
      | EventNotFound
      | EventDeliveryConflict
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * Has an enabled workflow follow the workstream, for the event kinds that
     * start the version in the library. The enablement's live subscription
     * becomes the version's; one of another workstream ends as moved. Only
     * from the revision expected: a change that comes late changes nothing.
     * Refused while another enablement of the workflow follows the workstream,
     * unless it is what this `replaces` (team-coordinator 0024).
     */
    subscribeWorkflow(
      from: ManagerWrite,
      input: EnablementChange & {
        readonly version: number
        readonly workstreamId: WorkstreamId
        readonly replaces?: ReadonlyArray<EnablementId> | undefined
        readonly createdBy: WriteAuthor
      }
    ): Effect.Effect<
      WrittenWorkflowSubscription,
      | EnablementChangeError
      | WorkflowAlreadyEnabled
      | WorkflowFollowsNothing
      | WorkflowNotFound
      | WorkstreamNotFound
    >
    /**
     * Ends what the enabled workflow follows, from the revision expected; for
     * good, when it was disabled. Its events still pending are settled with it.
     */
    endWorkflowSubscription(
      from: ManagerWrite,
      input: EnablementChange & { readonly reason: WorkflowSubscriptionEndReason }
    ): Effect.Effect<EndedWorkflowSubscription, EnablementChangeError>
    /** The Agent Manager's report of an event for the enabled workflow. */
    reportWorkflowDelivery(
      from: ManagerWrite,
      input: {
        readonly managerId: ManagerId
        readonly enablementId: EnablementId
        readonly eventId: EventId
        readonly outcome: WorkflowDeliveryOutcome
      }
    ): Effect.Effect<
      WrittenEvent,
      EnablementMismatch | EventNotFound | EventDeliveryConflict | IdempotencyKeyReused | StoreError
    >
    /** The engineer puts away an event that was not delivered. */
    dismissEvent(
      idempotency: Idempotency,
      eventId: EventId,
      by: WriteAuthor
    ): Effect.Effect<
      WrittenEvent,
      EventNotFound | EventDeliveryConflict | IdempotencyKeyReused | StoreError
    >
    /**
     * Keeps a reading of a forge item as its next version, and records each
     * change from the reading kept before it as an event for the item's live
     * subscribers, and for the enabled workflows that follow a workstream it
     * is linked in, in one transaction (0008, workflows 0009). A reading based on another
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
     * The events still pending for a machine, at the cursor that recorded
     * each, after `afterCursor`: those in the log, then each new one. Each as
     * it is when read; one no longer pending is passed over. It does not end
     * by itself. They are the events of the machine's sessions, and with
     * `workflows` those of the workflows enabled on it, which stay pending
     * without. Another machine's are never given out (team-coordinator 0018).
     */
    pendingEvents(reader: {
      readonly machine: OwningMachine
      readonly afterCursor?: number | undefined
      readonly workflows?: boolean
    }): Stream.Stream<EventEnvelope, StoreError>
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
     * superseded, those a pointer links (evidence-pointers-jira 0004), and
     * those a workstream itself links while an enabled workflow follows it for
     * a forge's events (workflows 0009), each once, in no set order.
     */
    readonly followedForgeItems: Effect.Effect<ReadonlyArray<string>, StoreError>
    isWorkflowItemLinked(
      workstreamId: WorkstreamId,
      address: string
    ): Effect.Effect<boolean, StoreError>
  }
>()("kunkodo/workstream-coordinator/EventStore") {
  static readonly layer = Layer.effect(
    EventStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const feed = yield* ChangeFeed
      const ids = yield* IdGenerator
      const jiraSites = yield* JiraSites
      const { keyed, keyedForSession, keyedForEnablement, unkeyed } = makeWrites(
        "EventStore",
        sql,
        feed
      )
      const sessionMachines = makeSessionMachines(sql)
      const rows = makeEventRows(sql, makeAppendChange(sql), ids)
      const { requireVersion, findEnablement, requireEnablement, saveEnablement } =
        makeWorkflowRows(sql)
      const team = makeTeamRows(sql)

      const findAttachment = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ workstreamId: WorkstreamId }),
        execute: (sessionId) =>
          sql`
            SELECT workstream_id AS "workstreamId" FROM session_attachments
            WHERE session_id = ${sessionId}
          `
      })

      const findWorkstream = SqlSchema.findOneOption({
        Request: WorkstreamId,
        Result: Schema.Struct({ id: WorkstreamId }),
        execute: (id) => sql`SELECT id FROM workstreams WHERE id = ${id}`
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

      // A member's write, or one of an Agent Manager's for its session.
      const keyedFrom = <E, R>(
        operation: string,
        from: Idempotency | ManagerWrite,
        sessionId: SessionId | undefined,
        write: Effect.Effect<WrittenSubscription, E, R>
      ) => {
        if ("scope" in from) return keyed(operation, WrittenSubscription, from, write)
        return sessionId === undefined
          ? Effect.die(new Error(`${operation} on the manager group is for a session`))
          : keyedForSession(operation, WrittenSubscription, from, sessionId, write)
      }

      const subscribe = (
        from: Idempotency | ManagerWrite,
        input: {
          readonly sessionId: SessionId
          readonly target: SubscriptionTargetInput
          readonly createdBy: WriteAuthor
        }
      ) =>
        keyedFrom(
          "Subscribe",
          from,
          input.sessionId,
          Effect.gen(function* () {
            const target = yield* resolveTarget(input.sessionId, input.target)
            const now = yield* Clock.currentTimeMillis
            return yield* rows.subscribe(
              input.sessionId,
              target,
              yield* resolveAuthor(input.createdBy),
              now
            )
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.Subscribe")))

      const unsubscribe = (
        from: Idempotency | ManagerWrite,
        subscriptionId: SubscriptionId,
        sessionId?: SessionId
      ) =>
        keyedFrom(
          "Unsubscribe",
          from,
          sessionId,
          Effect.gen(function* () {
            if (sessionId !== undefined && (yield* rows.isChecker(sessionId))) {
              return yield* new CheckerSubscriptionForbidden({ sessionId })
            }
            const found = yield* rows.findSubscription(subscriptionId)
            const session = Option.isSome(found)
              ? subscriberSession(found.value.subscription.subscriber)
              : undefined
            if (
              Option.isNone(found) ||
              session === undefined ||
              (sessionId !== undefined && session !== sessionId)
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

      const endSessionSubscriptions = (from: ManagerWrite, sessionId: SessionId) =>
        keyedForSession(
          "EndSessionSubscriptions",
          EndedSubscriptions,
          from,
          sessionId,
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            // Kept, so that it follows nothing again: the Agent Manager may
            // report a session the Coordinator has never seen.
            yield* rows.recordClosure(sessionId, now)
            return yield* rows.endAllOf(sessionId, "session_closed", now)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.EndSessionSubscriptions")))

      // The enablement a change is for, as it is before the change, which the
      // caller applies in this transaction, from the revision the Agent
      // Manager expected.
      const enablementAt = Effect.fnUntraced(function* (
        machine: OwningMachine,
        change: EnablementChange
      ) {
        const enablement = yield* requireEnablement(machine, change)
        const { enablementId, revision, disabledAt } = enablement
        if (disabledAt === null && revision !== change.expectedRevision) {
          return yield* new EnablementRevisionConflict({ enablementId, revision })
        }
        return enablement
      })

      /**
       * Refuses to have two enablements of a workflow follow a workstream: one
       * event would run it twice (team-coordinator 0007, 0024). What is there
       * gives way only to a call that names it, and only if it is of the same
       * machine, or of one that was revoked. So no call that comes late, or from
       * an Agent Manager that does not know of this, takes a place. A database
       * from before this rule can have several there: the call names them all,
       * and they give way together or not at all.
       */
      const takeWorkflow = Effect.fnUntraced(function* (
        machine: OwningMachine,
        {
          workflowId,
          workstreamId,
          replaces = []
        }: {
          readonly workflowId: WorkflowId
          readonly workstreamId: WorkstreamId
          readonly replaces?: ReadonlyArray<EnablementId> | undefined
        },
        now: number
      ) {
        const live = yield* rows.findLiveOfWorkflow(workstreamId, workflowId)
        const there = yield* Effect.forEach(live, ({ row, enablementId }) =>
          Effect.gen(function* () {
            const enablement = Option.getOrUndefined(yield* findEnablement(enablementId))
            const owner =
              enablement === undefined
                ? undefined
                : Option.getOrUndefined(yield* team.ownerOf(enablement.machine))
            if (enablement === undefined || owner === undefined)
              return yield* Effect.die(new Error("An enablement that follows has no machine"))
            const { holder, active } = owner
            const replaceable = enablement.machine === machine || !active
            return { row, enablement, held: { enablementId, holder, replaceable } }
          })
        )
        const [first, ...rest] = there.map(({ held }) => held)
        if (first === undefined) return
        const named = new Set(replaces)
        if (
          named.size !== there.length ||
          !there.every(({ held }) => held.replaceable && named.has(held.enablementId))
        )
          return yield* new WorkflowAlreadyEnabled({
            workflowId,
            workstreamId,
            held: [first, ...rest]
          })
        for (const { row, enablement } of there) {
          yield* saveEnablement({
            ...enablement,
            revision: enablement.revision + 1,
            kinds: [],
            disabledAt: now
          })
          yield* rows.endWorkflow(enablement.enablementId, row, "workflow_disabled", now)
        }
      })

      const subscribeWorkflow = (
        from: ManagerWrite,
        input: EnablementChange & {
          readonly version: number
          readonly workstreamId: WorkstreamId
          readonly replaces?: ReadonlyArray<EnablementId> | undefined
          readonly createdBy: WriteAuthor
        }
      ) =>
        keyedForEnablement(
          "SubscribeWorkflow",
          WrittenWorkflowSubscription,
          from,
          input,
          Effect.gen(function* () {
            const { managerId, enablementId, workflowId, version, workstreamId } = input
            const enablement = yield* enablementAt(from.machine, input)
            if (enablement.disabledAt !== null) {
              return yield* new EnablementDisabled({ enablementId })
            }
            // The kinds are the version's own, never the caller's.
            const { body } = yield* requireVersion(workflowId, version)
            const trigger = body.type === "data" ? body.definition.trigger : undefined
            if (trigger?.type !== "event") {
              return yield* new WorkflowFollowsNothing({ workflowId, version })
            }
            if (Option.isNone(yield* findWorkstream(workstreamId))) {
              return yield* new WorkstreamNotFound({ workstreamId })
            }
            const live = yield* rows.findLiveOfEnablement(enablementId)
            const { subscriber: before, target: followed } = live?.subscription ?? {}
            const stays = followed?.type === "workstream" && followed.workstreamId === workstreamId
            if (
              live !== undefined &&
              stays &&
              before?.type === "workflow" &&
              before.version === version
            ) {
              return { ...live, revision: enablement.revision }
            }
            const now = yield* Clock.currentTimeMillis
            if (!stays) yield* takeWorkflow(from.machine, input, now)
            const revision = enablement.revision + 1
            // A kind it goes on following is followed since it was; any other,
            // and every kind in another workstream, since now.
            const since = new Map(
              stays ? enablement.kinds.map((known) => [known.kind, known.since]) : []
            )
            yield* saveEnablement({
              ...enablement,
              revision,
              kinds: agentEventKinds
                .filter((kind) => trigger.kinds.includes(kind))
                .map((kind) => ({ kind, since: since.get(kind) ?? now }))
            })
            const subscriber = {
              type: "workflow",
              managerId,
              enablementId,
              workflowId,
              version
            } as const
            const target = { type: "workstream", workstreamId, kinds: trigger.kinds } as const
            if (live !== undefined && stays) {
              return { ...(yield* rows.moveToVersion(live, subscriber, target, now)), revision }
            }
            if (live !== undefined)
              yield* rows.endWorkflow(enablementId, live, "workflow_moved", now)
            return {
              ...(yield* rows.follow(
                subscriber,
                target,
                yield* resolveAuthor(input.createdBy),
                now
              )),
              revision
            }
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.SubscribeWorkflow")))

      const endWorkflowSubscription = (
        from: ManagerWrite,
        input: EnablementChange & { readonly reason: WorkflowSubscriptionEndReason }
      ) =>
        keyedForEnablement(
          "EndWorkflowSubscription",
          EndedWorkflowSubscription,
          from,
          input,
          Effect.gen(function* () {
            const { enablementId, reason } = input
            const enablement = yield* enablementAt(from.machine, input)
            if (enablement.disabledAt !== null) {
              if (reason !== "workflow_disabled") {
                return yield* new EnablementDisabled({ enablementId })
              }
              return { revision: enablement.revision, subscription: null, cursor: null }
            }
            const now = yield* Clock.currentTimeMillis
            const revision = enablement.revision + 1
            yield* saveEnablement({
              ...enablement,
              revision,
              kinds: [],
              disabledAt: reason === "workflow_disabled" ? now : null
            })
            const live = yield* rows.findLiveOfEnablement(enablementId)
            const ended = yield* rows.endWorkflow(enablementId, live, reason, now)
            return { revision, ...(ended ?? { subscription: null, cursor: null }) }
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.EndWorkflowSubscription")))

      const requireEvent = Effect.fnUntraced(function* (
        eventId: EventId,
        isFor: (subscriber: EventRecord["subscriber"]) => boolean = () => true
      ) {
        const found = yield* rows.findEvent(eventId)
        if (Option.isNone(found) || !isFor(found.value.record.subscriber)) {
          return yield* new EventNotFound({ eventId })
        }
        return found.value
      })

      // A pending event's outcome, once. The same report again, as after a
      // lost answer, answers as it is.
      const setOutcome = Effect.fnUntraced(function* (
        row: EventRow,
        outcome: DeliveryOutcome | WorkflowDeliveryOutcome
      ) {
        const { delivery, id: eventId } = row.record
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
        const same =
          delivery.type === outcome.type &&
          (delivery.type !== "undelivered" ||
            (outcome.type === "undelivered" && delivery.reason === outcome.reason))
        if (same) return row
        return yield* new EventDeliveryConflict({ eventId, delivery: delivery.type })
      })

      const reportDelivery = (
        from: ManagerWrite,
        input: {
          readonly sessionId: SessionId
          readonly eventId: EventId
          readonly outcome: DeliveryOutcome
        }
      ) =>
        keyedForSession(
          "ReportEventDelivery",
          WrittenEvent,
          from,
          input.sessionId,
          Effect.gen(function* () {
            const row = yield* requireEvent(
              input.eventId,
              (subscriber) => subscriberSession(subscriber) === input.sessionId
            )
            return yield* setOutcome(row, input.outcome)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.ReportEventDelivery")))

      const reportWorkflowDelivery = (
        from: ManagerWrite,
        input: {
          readonly managerId: ManagerId
          readonly enablementId: EnablementId
          readonly eventId: EventId
          readonly outcome: WorkflowDeliveryOutcome
        }
      ) =>
        keyedForEnablement(
          "ReportWorkflowEventDelivery",
          WrittenEvent,
          from,
          input,
          Effect.gen(function* () {
            const row = yield* requireEvent(
              input.eventId,
              (subscriber) =>
                subscriber.type === "workflow" && subscriber.enablementId === input.enablementId
            )
            return yield* setOutcome(row, input.outcome)
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.ReportWorkflowEventDelivery")))

      const dismissEvent = (idempotency: Idempotency, eventId: EventId, by: WriteAuthor) =>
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
            return yield* rows.setDelivery(
              row,
              { type: "dismissed", at, by: yield* resolveAuthor(by) },
              at
            )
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
        const host = integrationKeyOf(item.url, yield* jiraSites.current)?.host
        // A member by any account that one of their machines reported, found
        // in this transaction (team-coordinator 0023).
        const authorship = Effect.fnUntraced(function* (actor: ForgeActor | undefined) {
          if (actor === undefined) {
            const author: ForgeAuthor = { provider, login: null, trust: "unvouched" }
            return { author, members: [] }
          }
          const { login, trust, accountId } = actor
          const members =
            accountId === undefined || host === undefined
              ? []
              : yield* team.membersOfAccount({ provider, host, accountId })
          const author: ForgeAuthor = {
            provider,
            login,
            trust: members.length > 0 ? "engineer" : trust
          }
          return { author, members }
        })
        const changes: Array<{
          readonly change: DistributiveOmit<ForgeEvent, "workstreamId">
          /** Whose account the author's is: several can write as one. */
          readonly members: ReadonlyArray<NamedMember>
          readonly madeAt?: number
        }> = []
        for (const comment of reading.comments) {
          if (!(yield* rows.firstSeenComment(item.url, comment.id))) continue
          const { author, members } = yield* authorship(comment.author)
          changes.push({
            madeAt: comment.createdAt,
            members,
            change: {
              type: "forge_comment_added",
              item,
              author,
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
          const { author, members } = yield* authorship(state.by)
          changes.push({
            members,
            change: {
              type: "forge_state_changed",
              item,
              author,
              state: state.value,
              ...(state.status === undefined ? {} : { status: state.status })
            }
          })
        }
        if (head !== undefined && head.sha !== before.headSha) {
          const { author, members } = yield* authorship(head.by)
          changes.push({
            members,
            change: {
              type: "forge_commits_pushed",
              item,
              author,
              headSha: head.sha
            }
          })
        }
        if (
          checks !== undefined &&
          (checks.state !== before.checks || head?.sha !== before.headSha)
        ) {
          const { author, members } = yield* authorship(checks.by)
          changes.push({
            members,
            change: {
              type: "forge_checks_changed",
              item,
              author,
              ...(head === undefined ? {} : { headSha: head.sha }),
              checks: checks.state
            }
          })
        }
        return changes
      })

      // Since when an enabled workflow's live subscription follows the kind.
      // Both are written together, so one without the other is a bug.
      const followedSince = Effect.fnUntraced(function* (
        { subscriber }: Subscription,
        kind: AgentEventKind
      ) {
        const found =
          subscriber.type === "workflow"
            ? yield* findEnablement(subscriber.enablementId)
            : Option.none<Enablement>()
        const known = Option.isSome(found)
          ? found.value.kinds.find((followed) => followed.kind === kind)
          : undefined
        return known === undefined
          ? yield* Effect.die(new Error("An enablement does not keep what it follows"))
          : known.since
      })

      // Which of the members who write as an account an event names: the one
      // whose machine the workflow told is enabled on, since the comment can be
      // theirs; else the first. One account is nearly always one member's.
      const memberFor = Effect.fnUntraced(function* (
        { subscriber }: Subscription,
        members: ReadonlyArray<NamedMember>
      ) {
        const [first] = members
        if (members.length < 2 || subscriber.type !== "workflow") return first
        const enablement = yield* findEnablement(subscriber.enablementId)
        const owner = Option.isNone(enablement)
          ? Option.none()
          : yield* team.ownerOf(enablement.value.machine)
        return Option.isNone(owner)
          ? first
          : (members.find(({ id }) => id === owner.value.holder.member.id) ?? first)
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
            yield* rows.nameCommit(item.url, reading.head?.sha)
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
            if (changes.length === 0) {
              return { metadata: kept.metadata, version: kept.version, cursor }
            }
            const followers = yield* rows.findLiveOfItem(item.url)
            const places = yield* rows.findLinkingWorkstreams(item.url)
            for (const { change, members, madeAt } of changes) {
              const told = followers.map(({ subscription }) => ({
                subscription,
                since: subscription.createdAt
              }))
              // A workflow hears of a comment made since the item is linked
              // where it follows and since it follows comments, both with no
              // break: the later of the two (workflows 0009).
              for (const { workstreamId, since } of places) {
                for (const row of yield* rows.findWorkflowsFollowing(workstreamId, change.type)) {
                  const { subscription } = row
                  const followed = yield* followedSince(subscription, change.type)
                  told.push({ subscription, since: Math.max(followed, since) })
                }
              }
              for (const { subscription, since } of told) {
                const { id: subscriptionId, subscriber, target } = subscription
                if (subscriber.type === "unknown" || target.type === "unknown") continue
                // A comment made before that is not its news.
                if (madeAt !== undefined && madeAt < since) continue
                const member = yield* memberFor(subscription, members)
                const event: ForgeEvent = {
                  ...change,
                  author: { ...change.author, ...(member === undefined ? {} : { member }) },
                  workstreamId: target.workstreamId
                }
                const recorded = yield* rows.recordEvent({ subscriber, subscriptionId, event }, now)
                cursor = recorded.cursor
              }
            }
            return { metadata: kept.metadata, version: kept.version, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("EventStore.refreshForgeItem")))

      const currentPending = Effect.fnUntraced(function* (
        cursor: number,
        eventId: EventId,
        machine: OwningMachine
      ) {
        const found = yield* rows.findEvent(eventId)
        if (Option.isNone(found) || found.value.record.delivery.type !== "pending") {
          return Option.none<EventEnvelope>()
        }
        const { subscriber } = found.value.record
        switch (subscriber.type) {
          case "session":
            if (!(yield* sessionMachines.has(machine, subscriber.sessionId)))
              return Option.none<EventEnvelope>()
            // A session that became a checker is never told (0003).
            if (yield* rows.isChecker(subscriber.sessionId)) return Option.none<EventEnvelope>()
            break
          case "workflow": {
            const enablement = yield* findEnablement(subscriber.enablementId)
            if (Option.isNone(enablement) || enablement.value.machine !== machine)
              return Option.none<EventEnvelope>()
            break
          }
          case "unknown":
            return Option.none<EventEnvelope>()
        }
        return Option.some({ cursor, record: found.value.record })
      })

      const pendingEvents = ({
        machine,
        afterCursor,
        workflows = false
      }: {
        readonly machine: OwningMachine
        readonly afterCursor?: number | undefined
        readonly workflows?: boolean
      }) =>
        feed.subscribe(afterCursor).pipe(
          Stream.mapEffect(({ cursor, change }) =>
            (change.type === "event" || (workflows && change.type === "workflow_event")) &&
            change.record.delivery.type === "pending"
              ? currentPending(cursor, change.record.id, machine).pipe(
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
        for (const url of yield* rows.findWorkflowItemUrls) followed.add(url)
        return [...followed]
      }).pipe(
        Effect.catchTags(storeFailures("EventStore.followedForgeItems")),
        Effect.withSpan("EventStore.followedForgeItems")
      )

      const linkedItem = SqlSchema.findOneOption({
        Request: Schema.Struct({ workstreamId: WorkstreamId, url: Schema.String }),
        Result: Schema.Struct({ url: Schema.String }),
        execute: ({ workstreamId, url }) => sql`
          SELECT url FROM workstream_items WHERE workstream_id = ${workstreamId} AND url = ${url}
        `
      })
      const isWorkflowItemLinked = Effect.fn("EventStore.isWorkflowItemLinked")(
        function* (workstreamId: WorkstreamId, address: string) {
          const item = forgeItemRefOf(address, yield* jiraSites.current)
          if (item === undefined) return false
          return Option.isSome(yield* linkedItem({ workstreamId, url: canonicalItemUrl(item.url) }))
        },
        Effect.catchTags(storeFailures("EventStore.isWorkflowItemLinked"))
      )

      return EventStore.of({
        subscribe,
        unsubscribe,
        listSubscriptions,
        endSessionSubscriptions,
        reportDelivery,
        subscribeWorkflow,
        endWorkflowSubscription,
        reportWorkflowDelivery,
        dismissEvent,
        refreshForgeItem,
        pendingEvents,
        readForgeItem,
        followedForgeItems,
        isWorkflowItemLinked
      })
    })
  )
}
