import {
  Attachment,
  ClientCoordinatorRpcs,
  type CreatedSession,
  Entry,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  PersonEntryInput,
  SessionNotAttached,
  StoreError,
  type SessionId,
  Workstream,
  type WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { decisionEvents, type DecisionEventManager } from "./DecisionEvents.ts"
import {
  decisionSubmission,
  ReviewOvertaken,
  reviewOvertaken,
  reviewSubmission,
  type DecisionSubmission,
  type DecisionWriteResult,
  type DecisionWriteState,
  type ReviewDecisionInput,
  type ReviewDecisionsInput,
  type WriteDecisionInput,
  type WrittenDecisionEntry
} from "./DecisionWrites.ts"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { type Store, type FeedStatus, FeedUnavailable, store, type WrapCollection } from "./Feed.ts"
import {
  workstreamCollections,
  workstreamHistory,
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
    IdempotencyKeyReused,
    InvalidDecisionReference,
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
  manager?: DecisionEventManager
) {
  const { workstreams, entries, attachments } = workstreamCollections(runtime, wrap, reconnect)
  const feeds = [workstreams, entries, attachments]
  let subscriptions: Array<{ unsubscribe(): void }> = []
  let unwatchEntries: (() => void) | undefined
  const events = decisionEvents(manager, (id) => entries.collection.get(id))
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
      default:
        return `action:${action.input.idempotencyKey}`
    }
  }

  async function run<A extends { readonly cursor: number }, E>(
    action: Action,
    method: keyof Coordinator,
    state: ProjectionState,
    send: (rpc: Coordinator) => Effect.Effect<A, E>,
    shows: (answer: A, through: number) => boolean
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
            if (lost || !live()) return yield* new FeedUnavailable()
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
  const showsEntry = ({ entry, cursor }: WrittenDecisionEntry, through: number) =>
    showsWrite(
      entries.collection.get(entry.id),
      cursor,
      through,
      (row) => sameEntry(row, entry),
      false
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
    events.notify(write.submission, answer.entry)
  }
  const reconcileWrites = () => {
    const { status, position } = entries.state.getSnapshot()
    if (status !== "live") return
    for (const write of unconfirmedWrites) {
      const state = write.state
      if (state.status !== "sent-but-unconfirmed") continue
      if (state.answer) {
        if (showsEntry(state.answer, position?.last.cursor ?? 0)) confirmWrite(write, state.answer)
      } else if (
        write.generation !== entryGeneration &&
        !reviewOvertaken(write.submission, entries.collection.values())
      ) {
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
        previous.submission.tellAgent !== submission.tellAgent ||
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
    // What the engineer had seen of the log, so that no retry or recovery of
    // it lands over a review made since.
    const seen = {
      ...submission,
      seenThrough: entries.state.getSnapshot().position?.last.cursor ?? 0
    }
    const write: DecisionAttempt = { submission: seen, state: { ...seen, status: "sending" } }
    writes.set(key, write)
    return dispatch(write)
  }

  function retryWrite(write: DecisionAttempt) {
    if (write.state.status === "sending") return write.result!
    if (write.state.status === "confirmed")
      return Promise.resolve({ ...write.state.answer, confirmation: "confirmed" as const })
    if (reviewOvertaken(write.submission, entries.collection.values()))
      return Promise.reject(
        new ReviewOvertaken({ idempotencyKey: write.submission.input.idempotencyKey })
      )
    return dispatch(write)
  }

  const reviewDecisions = (input: ReviewDecisionsInput) => submitDecision(reviewSubmission(input))

  const membershipAt = (sessionId: SessionId, through: number) => {
    const row = attachments.collection.get(sessionId)
    return row === undefined ? null : row.cursor <= through ? row : undefined
  }

  return {
    workstreams: workstreams.collection,
    workstreamState: workstreams.state,
    entries: entries.collection,
    entryState: entries.state,
    attachments: attachments.collection,
    attachmentState: attachments.state,
    pending: actions.view,
    decisionWrites: decisionWrites.view,
    decisionEvents: events.state,
    retryDecisionWrite: (key: string) => {
      const write = writes.get(key)
      return write && retryWrite(write)
    },
    /** Forgets a failed write, or an unconfirmed one a newer review overtook. */
    dismissDecisionWrite(key: string) {
      const write = writes.get(key)
      const state = write?.state
      const overtaken =
        state?.status === "sent-but-unconfirmed" &&
        reviewOvertaken(write!.submission, entries.collection.values())
      if (state?.status !== "failed" && !overtaken) return
      unconfirmedWrites.delete(write!)
      writes.delete(key)
      publishWrites()
    },
    retryDecisionEvent: events.retry,
    dismissDecisionEvent: events.dismiss,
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
      if (subscriptions.length > 0) return
      events.start()
      unwatchEntries = entries.state.subscribe(onEntryStateChange)
      onEntryStateChange()
      // Keep these app-wide projections live when the engineer changes pages.
      subscriptions = [
        workstreams.collection.subscribeChanges(() => {}),
        entries.collection.subscribeChanges(() => {}),
        attachments.collection.subscribeChanges(() => {})
      ]
    },
    async cleanup() {
      events.stop()
      unwatchEntries?.()
      unwatchEntries = undefined
      entryLive = false
      for (const subscription of subscriptions) subscription.unsubscribe()
      subscriptions = []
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
    attachSession: (input: Input<"AttachSession">) =>
      run(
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
          )
      ),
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
          )
      )
  }
}
