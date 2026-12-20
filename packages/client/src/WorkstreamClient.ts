import {
  Attachment,
  ClientCoordinatorRpcs,
  type CreatedSession,
  Entry,
  type EntryId,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  SessionNotAttached,
  StoreError,
  type SessionId,
  Workstream,
  type WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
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

const sameWorkstream = Schema.toEquivalence(Workstream)
const sameEntry = Schema.toEquivalence(Entry)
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
  reconnect?: Store<number>
) {
  const { workstreams, entries, attachments } = workstreamCollections(runtime, wrap, reconnect)
  const feeds = [workstreams, entries, attachments]
  let subscriptions: Array<{ unsubscribe(): void }> = []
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
            yield* Schema.encodeUnknownEffect(payloadSchema)(action.input).pipe(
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
  const writeEntry = (input: Input<"WriteEntry">) =>
    run(
      { type: "entry", input },
      "WriteEntry",
      entries.state,
      (rpc) => rpc.WriteEntry(input),
      ({ entry, cursor }, through) =>
        showsWrite(
          entries.collection.get(entry.id),
          cursor,
          through,
          (row) => sameEntry(row, entry),
          false
        )
    )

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
      // Keep these app-wide projections live when the engineer changes pages.
      subscriptions = [
        workstreams.collection.subscribeChanges(() => {}),
        entries.collection.subscribeChanges(() => {}),
        attachments.collection.subscribeChanges(() => {})
      ]
    },
    async cleanup() {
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
    reviewDecision: ({
      decisionId,
      verdict,
      text,
      ...input
    }: Omit<Input<"WriteEntry">, "entry"> & {
      readonly decisionId: EntryId
      readonly verdict: "approve" | "dispute"
      readonly text: string
    }) => writeEntry({ ...input, entry: { type: "review", verdict, targets: [decisionId], text } }),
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
