import {
  Attachment,
  ClientCoordinatorRpcs,
  type CreatedSession,
  CheckerSubscriptionForbidden,
  Entry,
  type EntryId,
  type Link,
  EventDeliveryConflict,
  EventNotFound,
  EventRecord,
  NotSessionWorkstream,
  SessionClosed,
  Subscription,
  SubscriptionNotFound,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  PersonEntryInput,
  ReviewConflict,
  SessionNotAttached,
  StoreError,
  type SessionId,
  type MachineId,
  SessionNotOnMachine,
  SessionNotFound,
  type WorkflowId,
  type WorkflowRunId,
  Workstream,
  type WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { integrationsClient } from "./IntegrationsClient.ts"
import {
  decisionSubmission,
  reviewSubmission,
  type DecisionSubmission,
  type DecisionWriteResult,
  type DecisionWriteState,
  type ReviewDecisionInput,
  type ReviewDecisionsInput,
  type WriteDecisionInput,
  type WrittenDecisionEntry
} from "./DecisionWrites.ts"
import { teamClient } from "./TeamClient.ts"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { type Store, type FeedStatus, FeedUnavailable, store, type WrapCollection } from "./Feed.ts"
import {
  workstreamCollections,
  workstreamHistory,
  forgeItemUrlForLink,
  runPointers,
  workflowVersionKey,
  sessionEvents,
  sessionPointers,
  decisionEvents,
  staleEvents,
  type Coordinator,
  type WorkstreamRow,
  type CoordinatorRuntime
} from "./WorkstreamCollections.ts"

type Input<K extends keyof Coordinator> = Parameters<Coordinator[K]>[0]
export type WorkstreamAction =
  | { readonly type: "create"; readonly input: Input<"CreateWorkstream"> }
  | { readonly type: "edit"; readonly input: Input<"UpdateWorkstream"> }
  | { readonly type: "entry"; readonly input: Input<"WriteEntry"> }
  | { readonly type: "attach"; readonly input: Input<"AttachSession"> }
  | { readonly type: "detach"; readonly input: Input<"DetachSession"> }
  | { readonly type: "subscribe"; readonly input: Input<"Subscribe"> }
  | { readonly type: "unsubscribe"; readonly input: Input<"Unsubscribe"> }
  | { readonly type: "dismiss-event"; readonly input: Input<"DismissEvent"> }

type Action = WorkstreamAction

/** Present the pending fields without writing them to the synced collection. */
export function withPendingWorkstream(
  row: WorkstreamRow,
  pending: readonly WorkstreamAction[]
): WorkstreamRow {
  const action = pending.find(({ type, input }) => type === "edit" && input.workstreamId === row.id)
  if (action?.type !== "edit") return row
  const { workstreamId: _id, idempotencyKey: _key, ...fields } = action.input
  return { ...row, ...fields }
}

/** Present a pending move or detach without fabricating an attachment time. */
export function withPendingMembership(
  sessionId: SessionId,
  membership: Attachment | null | undefined,
  pending: readonly WorkstreamAction[]
): WorkstreamId | null | undefined {
  const action = pending.find(
    ({ type, input }) => (type === "attach" || type === "detach") && input.sessionId === sessionId
  )
  if (action?.type === "attach") return action.input.workstreamId
  if (action?.type === "detach") return null
  return membership === null ? null : membership?.workstreamId
}

type Confirmation = "confirmed" | "sent-but-unconfirmed"
type Confirmed<A> = A & { readonly confirmation: Confirmation }

export class WorkstreamActionFailed extends Schema.TaggedError<
  WorkstreamActionFailed,
  { readonly brand: unique symbol }
>()("WorkstreamActionFailed", {
  idempotencyKey: Schema.String,
  outcome: Schema.Literals(["invalid", "rejected", "reply-unconfirmed"]),
  cause: Schema.Unknown
}) {}

const isRejection = Schema.is(
  Schema.Union([
    CheckerSubscriptionForbidden,
    EventDeliveryConflict,
    EventNotFound,
    NotSessionWorkstream,
    SessionClosed,
    SubscriptionNotFound,
    IdempotencyKeyReused,
    InvalidDecisionReference,
    InvalidDecisionSourceTrust,
    ReviewConflict,
    SessionNotAttached,
    StoreError,
    WorkstreamNotFound
  ])
)

const isStoreError = Schema.is(StoreError)
const sameWorkstream = Schema.toEquivalence(Workstream)
const sameEntry = Schema.toEquivalence(Entry)
const sameEntryInput = Schema.toEquivalence(PersonEntryInput)
const sameAttachment = Schema.toEquivalence(Attachment)
const sameSubscription = Schema.toEquivalence(Subscription)
const sameEvent = Schema.toEquivalence(EventRecord)

type ProjectionState = Store<{
  readonly status: FeedStatus
  readonly position: { readonly last: { readonly cursor: number } } | null | undefined
}>

function showsWrite<Row extends { readonly cursor: number }>(
  row: Row | undefined,
  cursor: number,
  through: number,
  matches: (row: Row) => boolean,
  supersedable: boolean
) {
  return (
    row !== undefined &&
    row.cursor <= through &&
    (row.cursor === cursor ? matches(row) : supersedable && row.cursor > cursor)
  )
}

const definiteAttachmentFailures = new Set([
  "token",
  "challenge",
  "listener",
  "workstream_not_found",
  "coordinator_rejected"
])

export function workstreamClientFromRuntime(
  runtime: CoordinatorRuntime,
  wrap?: WrapCollection,
  reconnect?: Store<number>,
  local?: {
    readonly machineId?: MachineId
    readonly hasSession: (id: SessionId) => boolean
    readonly verifySession: (id: SessionId, signal: AbortSignal) => Promise<unknown>
    readonly listState?: Store<{ readonly status: FeedStatus }>
  }
) {
  const collections = workstreamCollections(runtime, wrap, reconnect)
  const { workstreams, entries, attachments, subscriptions, events, forgeItems, workflowVersions } =
    collections
  const team = teamClient(
    runtime,
    collections,
    local?.machineId,
    local?.hasSession ?? (() => false),
    local?.listState
  )
  const feeds = [
    workstreams,
    entries,
    attachments,
    subscriptions,
    events,
    forgeItems,
    workflowVersions,
    collections.members,
    collections.machines,
    collections.invitations
  ]
  const integrations = integrationsClient(runtime, reconnect)
  let keepLive: Array<{ unsubscribe(): void }> = []
  let unwatchEntries: (() => void) | undefined
  const pending = new Map<string, Action>()
  const actions = store<readonly Action[]>([])
  const publish = () => actions.set([...pending.values()])

  // Only the latest intent for a workstream edit or a session's membership
  // is displayed. Independent creates and entries keep their own keys.
  function slot(action: Action) {
    switch (action.type) {
      case "edit":
        return `workstream:${action.input.workstreamId}`
      case "attach":
      case "detach":
        return `session:${action.input.sessionId}`
      case "subscribe": {
        const { sessionId, target } = action.input
        let item: string
        if (target.type === "decision") item = target.decisionId
        else {
          const recognised = integrations.client.forgeItemRefOf(target.url)
          if (recognised.type === "sites-unknown") throw new FeedUnavailable()
          item = recognised.value?.url ?? target.url
        }
        return JSON.stringify(["subscribe", sessionId, target.workstreamId, target.type, item])
      }
      case "unsubscribe":
        return `subscription:${action.input.subscriptionId}`
      case "dismiss-event":
        return `event:${action.input.eventId}`
      default:
        return `action:${action.input.idempotencyKey}`
    }
  }

  async function run<A extends { readonly cursor: number }, E>(
    action: Action,
    method: keyof Coordinator,
    state: ProjectionState,
    send: (rpc: Coordinator) => Effect.Effect<A, E>,
    shows: (answer: A, through: number) => boolean,
    before?: Effect.Effect<unknown, FeedUnavailable | SessionNotOnMachine>
  ): Promise<Confirmed<A>> {
    const live = () => state.getSnapshot().status === "live"
    if (!live()) throw new FeedUnavailable()

    const key = slot(action)
    const confirmation = Promise.withResolvers<Confirmation>()
    const timer = new AbortController()
    let accepted: { answer: A } | undefined
    let lost = false
    const check = () => {
      const { status, position } = state.getSnapshot()
      if (status !== "live") lost = true
      if (accepted === undefined) return
      if (lost) confirmation.resolve("sent-but-unconfirmed")
      else if (shows(accepted.answer, position?.last.cursor ?? 0)) confirmation.resolve("confirmed")
    }
    // The feed publishes only after the collection's commit receipt. Watch
    // before dispatch, because the update can arrive ahead of the RPC reply.
    const unwatch = state.subscribe(check)
    pending.set(key, action)
    publish()
    try {
      let sent = false
      const answer = await runtime
        .runPromise(
          Effect.gen(function* () {
            const rpc = yield* CoordinatorClient
            const { payloadSchema } = ClientCoordinatorRpcs.requests.get(method)!
            yield* Schema.encodeUnknownEffect(payloadSchema, { errors: "all" })(action.input).pipe(
              Effect.mapError(
                (cause) =>
                  new WorkstreamActionFailed({
                    idempotencyKey: action.input.idempotencyKey,
                    outcome: "invalid",
                    cause
                  })
              )
            )
            if (before) yield* before
            if (lost || !live() || (before !== undefined && pending.get(key) !== action))
              return yield* new FeedUnavailable()
            sent = true
            return yield* send(rpc)
          })
        )
        .catch((cause: unknown) => {
          throw sent
            ? new WorkstreamActionFailed({
                idempotencyKey: action.input.idempotencyKey,
                outcome: isRejection(cause) ? "rejected" : "reply-unconfirmed",
                cause
              })
            : cause
        })
      accepted = { answer }
      check()
      const unconfirmed = () => confirmation.resolve("sent-but-unconfirmed")
      runtime
        .runPromise(Effect.sleep("15 seconds"), { signal: timer.signal })
        .then(unconfirmed, unconfirmed)
      return { ...answer, confirmation: await confirmation.promise }
    } finally {
      timer.abort()
      unwatch()
      // An earlier reply cannot clear or restore a later engineer's choice.
      if (pending.get(key) === action) {
        pending.delete(key)
        publish()
      }
    }
  }

  const showsWorkstream = (
    { workstream, cursor }: { workstream: Workstream; cursor: number },
    through: number
  ) =>
    showsWrite(
      workstreams.collection.get(workstream.id),
      cursor,
      through,
      (row) => sameWorkstream(row, workstream),
      true
    )
  const showsEntry = ({ entry, cursor }: WrittenDecisionEntry, through: number) => {
    // A receipt can end at an event recorded in the same transaction.
    const row = entries.collection.get(entry.id)
    return cursor <= through && row !== undefined && row.cursor <= cursor && sameEntry(row, entry)
  }
  const showsSubscription = (
    { subscription, cursor }: { subscription: Subscription; cursor: number },
    through: number
  ) =>
    showsWrite(
      subscriptions.collection.get(subscription.id),
      cursor,
      through,
      (row) => sameSubscription(row, subscription),
      true
    )

  const writeEntry = (input: Input<"WriteEntry">) =>
    run(
      { type: "entry", input },
      "WriteEntry",
      entries.state,
      (rpc) => rpc.WriteEntry(input),
      showsEntry
    )

  interface DecisionAttempt {
    readonly submission: DecisionSubmission
    state: DecisionWriteState
    result?: Promise<DecisionWriteResult>
    generation?: number
  }
  const writes = new Map<string, DecisionAttempt>()
  const decisionWrites = store<readonly DecisionWriteState[]>([])
  const publishWrites = () =>
    decisionWrites.set(Array.from(writes.values(), (write) => write.state))
  const unconfirmedWrites = new Set<DecisionAttempt>()
  let entryLive = false
  let entryGeneration = 0
  const confirmWrite = (write: DecisionAttempt, answer: WrittenDecisionEntry) => {
    unconfirmedWrites.delete(write)
    write.state = { ...write.submission, status: "confirmed", answer }
    publishWrites()
  }
  const reconcileWrites = () => {
    const { status, position } = entries.state.getSnapshot()
    if (status !== "live") return
    for (const write of unconfirmedWrites) {
      const state = write.state
      if (state.status !== "sent-but-unconfirmed") continue
      if (state.answer) {
        if (showsEntry(state.answer, position?.last.cursor ?? 0)) confirmWrite(write, state.answer)
      } else if (write.generation !== entryGeneration) {
        // Request the receipt once per live feed. A later row alone cannot
        // identify this write, and another lost reply must not spin retries.
        void dispatch(write).catch(() => {
          // dispatch records the refusal for the engineer to see.
        })
      }
    }
  }

  const onEntryStateChange = () => {
    const live = entries.state.getSnapshot().status === "live"
    if (live && !entryLive) entryGeneration++
    entryLive = live
    reconcileWrites()
  }

  function dispatch(write: DecisionAttempt) {
    unconfirmedWrites.delete(write)
    write.generation = entryGeneration
    const previous = write.state
    const { submission } = write
    write.state = { ...submission, status: "sending" }
    // Install the attempt before notifying subscribers that can retry.
    write.result = Promise.resolve()
      .then(() => writeEntry(submission.input))
      .then(
        (answer) => {
          if (answer.confirmation === "confirmed") confirmWrite(write, answer)
          else {
            write.state = { ...submission, status: "sent-but-unconfirmed", answer }
            unconfirmedWrites.add(write)
            publishWrites()
            reconcileWrites()
          }
          return answer
        },
        (cause: unknown) => {
          // A recovery attempt that the store could not answer says nothing
          // about the first attempt, which may still have been written.
          const refused =
            cause instanceof WorkstreamActionFailed &&
            cause.outcome === "rejected" &&
            !isStoreError(cause.cause)
          if (previous.status === "sent-but-unconfirmed" && (previous.answer || !refused)) {
            write.state = { ...previous, cause }
          } else if (
            cause instanceof WorkstreamActionFailed &&
            cause.outcome === "reply-unconfirmed"
          ) {
            write.state = { ...submission, status: "sent-but-unconfirmed", cause }
          } else {
            write.state = { ...submission, status: "failed", cause }
            publishWrites()
            throw cause
          }
          unconfirmedWrites.add(write)
          publishWrites()
          reconcileWrites()
          const receipt = previous.status === "sent-but-unconfirmed" ? previous.answer : undefined
          return receipt
            ? { ...receipt, confirmation: "sent-but-unconfirmed" as const }
            : { confirmation: "sent-but-unconfirmed" as const, cause }
        }
      )
    publishWrites()
    return write.result
  }

  async function submitDecision(submission: DecisionSubmission) {
    const key = submission.input.idempotencyKey
    const previous = writes.get(key)
    if (previous !== undefined) {
      if (
        previous.submission.input.tellAgent !== submission.input.tellAgent ||
        previous.submission.input.workstreamId !== submission.input.workstreamId ||
        !sameEntryInput(previous.submission.input.entry, submission.input.entry)
      ) {
        throw new WorkstreamActionFailed({
          idempotencyKey: key,
          outcome: "rejected",
          cause: new IdempotencyKeyReused({ operation: "WriteEntry" })
        })
      }
      return retryWrite(previous)
    }
    // A review says how far the engineer had read the log: the Coordinator
    // refuses it, retried or recovered, once a person reviewed one of its
    // decisions after that (`ReviewConflict`).
    const seen: DecisionSubmission =
      submission.input.entry.type === "review"
        ? {
            ...submission,
            input: {
              ...submission.input,
              seenThrough: entries.state.getSnapshot().position?.last.cursor ?? 0
            }
          }
        : submission
    const write: DecisionAttempt = { submission: seen, state: { ...seen, status: "sending" } }
    writes.set(key, write)
    return dispatch(write)
  }

  function retryWrite(write: DecisionAttempt) {
    if (write.state.status === "sending") return write.result!
    if (write.state.status === "confirmed")
      return Promise.resolve({ ...write.state.answer, confirmation: "confirmed" as const })
    return dispatch(write)
  }

  const reviewDecisions = (input: ReviewDecisionsInput) => submitDecision(reviewSubmission(input))

  const eventsForEntry = (entryId: EntryId) =>
    Array.from(events.collection.base.values()).filter((row) => row.sourceEntryId === entryId)

  const membershipAt = (sessionId: SessionId, through: number) => {
    const row = attachments.collection.get(sessionId)
    return row === undefined ? null : row.cursor <= through ? row : undefined
  }

  const verifyLocalSession = (sessionId: SessionId) => {
    const known = attachments.collection.base.get(sessionId)?.attachment
    if (!local || (known && known.machineId !== local.machineId && !local.hasSession(sessionId)))
      return Effect.fail(new SessionNotOnMachine({ sessionId }))
    return Effect.tryPromise({
      try: (signal) => local.verifySession(sessionId, signal),
      catch: (error) =>
        Schema.is(SessionNotFound)(error)
          ? new SessionNotOnMachine({ sessionId })
          : new FeedUnavailable()
    }).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail(new FeedUnavailable())
      })
    )
  }

  return {
    ...team.client,
    canAttachSession(sessionId: SessionId) {
      return local?.hasSession(sessionId) === true
    },
    /**
     * Whether putting the session in its first workstream lets other people
     * read its transcript. Leave the session out for one not started yet.
     */
    firstAttachmentSharesTranscript(sessionId: SessionId | undefined, now = Date.now()) {
      if (
        attachments.state.getSnapshot().status !== "live" ||
        collections.members.state.getSnapshot().status !== "live" ||
        collections.invitations.state.getSnapshot().status !== "live"
      )
        return "unknown" as const
      if (sessionId !== undefined && attachments.collection.base.has(sessionId)) return false
      const activeMembers = Array.from(collections.members.collection.base.values()).filter(
        ({ revoked }) => revoked === undefined
      )
      const openInvitation = Array.from(collections.invitations.collection.base.values()).some(
        // One for another machine of a member's own brings in nobody new.
        ({ used, expires, memberId }) =>
          used === undefined && expires > now && memberId === undefined
      )
      return local?.machineId !== undefined || activeMembers.length > 1 || openInvitation
    },
    workstreams: workstreams.collection,
    workstreamState: workstreams.state,
    entries: entries.collection,
    entryState: entries.state,
    /** Sample the committed log after observing an entry change. */
    readChangeHead: (afterCursor: number, signal?: AbortSignal) =>
      runtime.runPromise(
        Effect.gen(function* () {
          const rpc = yield* CoordinatorClient
          const { headCursor } = yield* rpc.ReadChanges({ afterCursor, limit: 1 })
          return headCursor
        }),
        { signal }
      ),
    attachments: attachments.collection,
    attachmentState: attachments.state,
    pending: actions.view,
    decisionWrites: decisionWrites.view,
    subscriptions: subscriptions.collection,
    subscriptionState: subscriptions.state,
    events: events.collection,
    eventState: events.state,
    forgeItems: forgeItems.collection,
    forgeItemState: forgeItems.state,
    /** Every version of every workflow in the library: see `workflowLibrary`. */
    workflowVersions: workflowVersions.collection,
    workflowVersionState: workflowVersions.state,
    /** The version a run or an enablement is pinned to, whose steps it runs. */
    workflowVersion: (workflowId: WorkflowId, version: number) =>
      workflowVersions.collection.base.get(workflowVersionKey(workflowId, version)),
    pointersForRun: (runId: WorkflowRunId) => runPointers(runId, entries.collection.base.values()),
    /** The committed entries for a session, across the workstreams it has been in. */
    pointersForSession: (sessionId: SessionId) =>
      sessionPointers(sessionId, entries.collection.base.values()),
    /** The same metadata lookup serves decision links and pointer links. */
    forgeItemForLink(link: Link) {
      const url = forgeItemUrlForLink(link)
      return url === undefined ? undefined : forgeItems.collection.base.get(url)
    },
    eventsForSession: (sessionId: SessionId) =>
      sessionEvents(sessionId, events.collection.base.values()),
    eventsForDecision: (decisionId: EntryId) =>
      decisionEvents(decisionId, events.collection.base.values()),
    staleEventsForDecision: (decisionId: EntryId) =>
      staleEvents(decisionId, events.collection.base.values()),
    /** The committed events caused by this entry, even after reopening the app. */
    eventsForEntry,
    /** Undefined until the event projection has applied the whole receipt. */
    eventsForWrite: ({ entry, cursor }: WrittenDecisionEntry) => {
      const { status, position } = events.state.getSnapshot()
      return status === "live" && (position?.last.cursor ?? 0) >= cursor
        ? eventsForEntry(entry.id)
        : undefined
    },
    ...integrations.client,
    retryDecisionWrite: (key: string) => {
      const write = writes.get(key)
      return write && retryWrite(write)
    },
    dismissDecisionWrite(key: string) {
      if (writes.get(key)?.state.status !== "failed") return
      writes.delete(key)
      publishWrites()
    },
    history: (workstreamId: WorkstreamId) =>
      workstreamHistory(workstreamId, entries.collection.values()),
    /** Undefined means membership has yet to be established from the Coordinator. */
    membership(sessionId: SessionId): Attachment | null | undefined {
      const { status, position } = attachments.state.getSnapshot()
      if (status !== "live") return undefined
      const row = membershipAt(sessionId, position?.last.cursor ?? 0)
      return row === null ? null : row?.attachment
    },
    /** A live feed with no row can still leave the start's outcome unconfirmed. */
    membershipAfterCreate({
      id,
      workstream
    }: Pick<CreatedSession, "id" | "workstream">):
      | Attachment
      | "start-unconfirmed"
      | null
      | undefined {
      const { status, position } = attachments.state.getSnapshot()
      if (status !== "live") return undefined
      const through = position?.last.cursor ?? 0
      if (workstream?.type === "attached" && workstream.cursor > through) return undefined
      const row = membershipAt(id, through)
      if (row !== null) return row?.attachment
      if (workstream?.type === "failed" && workstream.reason === "unconfirmed")
        return "start-unconfirmed"
      if (workstream?.type === "unknown") return undefined
      if (workstream?.type === "failed" && !definiteAttachmentFailures.has(workstream.reason))
        return undefined
      return null
    },
    start() {
      if (keepLive.length > 0) return
      unwatchEntries = entries.state.subscribe(onEntryStateChange)
      onEntryStateChange()
      // Keep these app-wide projections live when the engineer changes pages.
      keepLive = [
        workstreams.collection.subscribeChanges(() => {}),
        entries.collection.subscribeChanges(() => {}),
        attachments.collection.subscribeChanges(() => {}),
        subscriptions.collection.subscribeChanges(() => {}),
        events.collection.subscribeChanges(() => {}),
        forgeItems.collection.subscribeChanges(() => {}),
        workflowVersions.collection.subscribeChanges(() => {}),
        collections.members.collection.subscribeChanges(() => {}),
        collections.machines.collection.subscribeChanges(() => {}),
        collections.invitations.collection.subscribeChanges(() => {})
      ]
      team.start()
      integrations.start()
    },
    async cleanup() {
      team.cleanup()
      integrations.cleanup()
      unwatchEntries?.()
      unwatchEntries = undefined
      entryLive = false
      for (const subscription of keepLive) subscription.unsubscribe()
      keepLive = []
      await Promise.all(feeds.map(({ collection }) => collection.cleanup()))
    },
    createWorkstream: (input: Input<"CreateWorkstream">) =>
      run(
        { type: "create", input },
        "CreateWorkstream",
        workstreams.state,
        (rpc) => rpc.CreateWorkstream(input),
        showsWorkstream
      ),
    updateWorkstream: (input: Input<"UpdateWorkstream">) =>
      run(
        { type: "edit", input },
        "UpdateWorkstream",
        workstreams.state,
        (rpc) => rpc.UpdateWorkstream(input),
        showsWorkstream
      ),
    subscribe: (input: Input<"Subscribe">) => {
      const submitted = { ...input, target: { ...input.target } }
      return run(
        { type: "subscribe", input: submitted },
        "Subscribe",
        subscriptions.state,
        (rpc) => rpc.Subscribe(submitted),
        showsSubscription
      )
    },
    unsubscribe: (input: Input<"Unsubscribe">) => {
      const submitted = { ...input }
      return run(
        { type: "unsubscribe", input: submitted },
        "Unsubscribe",
        subscriptions.state,
        (rpc) => rpc.Unsubscribe(submitted),
        showsSubscription
      )
    },
    dismissEvent: (input: Input<"DismissEvent">) => {
      const submitted = { ...input }
      return run(
        { type: "dismiss-event", input: submitted },
        "DismissEvent",
        events.state,
        (rpc) => rpc.DismissEvent(submitted),
        ({ record, cursor }, through) =>
          showsWrite(
            events.collection.get(record.id),
            cursor,
            through,
            (row) => sameEvent(row, record),
            false
          )
      )
    },
    writeEntry,
    writeDecision: (input: WriteDecisionInput) => submitDecision(decisionSubmission(input)),
    reviewDecisions,
    // Existing callers have no "Tell the agent" control.
    async reviewDecision({ decisionId, tellAgent = false, ...input }: ReviewDecisionInput) {
      const result = await reviewDecisions({ ...input, tellAgent, targets: [decisionId] })
      if (result.entry === undefined) throw result.cause
      return result
    },
    /** The same command attaches an unattached session and moves an attached one. */
    async attachSession(input: Input<"AttachSession">) {
      return run(
        { type: "attach", input },
        "AttachSession",
        attachments.state,
        (rpc) => rpc.AttachSession(input),
        ({ attachment, cursor }, through) =>
          showsWrite(
            attachments.collection.get(input.sessionId),
            cursor,
            through,
            (row) => row.attachment !== null && sameAttachment(row.attachment, attachment),
            true
          ),
        verifyLocalSession(input.sessionId)
      )
    },
    detachSession: (input: Input<"DetachSession">) =>
      run(
        { type: "detach", input },
        "DetachSession",
        attachments.state,
        (rpc) => rpc.DetachSession(input),
        ({ cursor }, through) =>
          showsWrite(
            attachments.collection.get(input.sessionId),
            cursor,
            through,
            (row) => row.attachment === null,
            true
          ),
        verifyLocalSession(input.sessionId)
      )
  }
}
