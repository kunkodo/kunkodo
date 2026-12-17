import {
  Checkout,
  Plan,
  SessionConfig,
  SessionState,
  type Project,
  type SessionId,
  type SessionSummary,
  SessionListCursor,
  type SessionListUpdate,
  type SessionUpdateEnvelope,
  UserMessageId
} from "@kunkodo/protocol"
import { Effect, type Layer, ManagedRuntime, Queue, Schema, Stream } from "effect"
import {
  AgentManagerClient,
  type AgentManagerOptions,
  type Connection
} from "./AgentManagerClient.ts"
import {
  CursorGap,
  FeedDisconnected,
  FeedUnavailable,
  waitFor,
  type Store,
  type FeedStatus,
  feed,
  store,
  type Batch,
  type Manager,
  type Runtime,
  type WrapCollection
} from "./Feed.ts"
import { notifySafely } from "./notifySafely.ts"
import {
  pendingPrompt,
  Transcript,
  type PendingPromptEntry,
  type TranscriptEntry,
  type TranscriptStatus
} from "./Transcript.ts"

type Input<K extends keyof Manager> = Parameters<Manager[K]>[0]
export type PendingAction =
  | PendingPromptEntry
  | {
      readonly type: "permission"
      readonly timestamp: number
      readonly input: Input<"ResolvePermissionRequest">
    }
  | {
      readonly type: "question"
      readonly timestamp: number
      readonly input: Input<"ResolveQuestionRequest">
    }

/** Apply an answer while its request is pending. An answer in the log always wins. */
export function withPendingAnswer(
  entry: TranscriptEntry,
  pending: readonly PendingAction[]
): TranscriptEntry {
  for (const action of pending) {
    if (
      entry.type === "permission" &&
      !entry.resolution &&
      action.type === "permission" &&
      entry.request.id === action.input.requestId
    )
      return {
        ...entry,
        resolution: { timestamp: action.timestamp, outcome: action.input.outcome }
      }
    if (
      entry.type === "question" &&
      !entry.resolution &&
      action.type === "question" &&
      entry.request.id === action.input.requestId
    )
      return {
        ...entry,
        resolution: { timestamp: action.timestamp, outcome: action.input.outcome }
      }
  }
  return entry
}

interface Position {
  /** Which fold the cursor counts in; 0 before any. A new fold restarts the count. */
  readonly history: number
  readonly cursor: number
  readonly status: TranscriptStatus
  readonly inFlight: readonly TranscriptEntry[]
}

/** How long an accepted action waits for the feed to reach its cursor. */
const confirmationTimeout = "15 seconds"

// The cache holds decoded values, including the protocol's open unions.
const isCheckpoint = Schema.is(
  Schema.Struct({
    storeId: Schema.NonEmptyString,
    cursor: Schema.Natural,
    head: Schema.Natural,
    status: Schema.Struct({
      state: Schema.optionalKey(SessionState),
      config: Schema.optionalKey(SessionConfig),
      title: Schema.optionalKey(Schema.String),
      checkout: Schema.optionalKey(Checkout),
      closedAt: Schema.optionalKey(Schema.Natural),
      usage: Schema.optionalKey(
        Schema.Struct({
          used: Schema.optionalKey(Schema.Natural),
          size: Schema.optionalKey(Schema.Natural),
          cost: Schema.optionalKey(
            Schema.Struct({ amount: Schema.Finite, currency: Schema.NonEmptyString })
          )
        })
      ),
      waitingPrompts: Schema.optionalKey(Schema.Array(UserMessageId)),
      plans: Schema.Record(
        Schema.String,
        Schema.Struct({ cursor: Schema.Natural, timestamp: Schema.Natural, plan: Plan })
      )
    })
  })
)

function terminal(status: FeedStatus) {
  return status === "stopped" || status === "failed" || status === "missing"
}

function transcript(
  sessionId: SessionId,
  seed: unknown,
  rows: Iterable<TranscriptEntry>,
  nextHistory: () => number,
  list?: ReturnType<typeof sessionList>
) {
  let log: Transcript | undefined
  let storeId: string | undefined
  let history = 0
  return (rpc: Manager) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // When caching, only a fresh caught_up identifies the database that
        // owns the log. Keep one shared list alive for all active transcripts.
        let currentStore: string | undefined
        let listLost: Effect.Effect<never, FeedDisconnected> | undefined
        if (list) {
          yield* Effect.acquireRelease(
            Effect.try({
              try: () => list.collection.subscribeChanges(() => {}),
              catch: () => new FeedDisconnected()
            }),
            (sub) => Effect.sync(() => sub.unsubscribe())
          )
          const current = yield* waitFor(list.state, (s) => s.status === "live")
          if (!current.position) return yield* new FeedDisconnected()
          const confirmedStore = current.position.storeId
          currentStore = confirmedStore
          listLost = Effect.gen(function* () {
            yield* waitFor(
              list.state,
              (s) => s.status !== "live" || s.position?.storeId !== confirmedStore
            )
            return yield* new FeedDisconnected()
          })
        }
        // The session stream has no caught_up. Sample its target once, before
        // subscribing, so new output can't keep moving the finish line.
        const getHead = rpc.GetSession({ sessionId })
        const { headCursor } = yield* listLost ? Effect.raceFirst(getHead, listLost) : getHead
        let snapshot = false
        if (!log || currentStore !== storeId || log.cursor > headCursor) {
          storeId = currentStore
          const resume =
            !log &&
            isCheckpoint(seed) &&
            seed.storeId === storeId &&
            seed.cursor <= seed.head &&
            seed.head <= headCursor
          log = resume ? Transcript.from(seed, rows) : new Transcript()
          history = nextHistory()
          snapshot = !resume
        }
        const active = log
        const fold = history
        const checkpoint = () => ({ ...active.checkpoint(), storeId })
        const position = () => ({
          history: fold,
          cursor: active.cursor,
          status: active.status,
          inFlight: active.inFlight
        })
        const start: Batch<TranscriptEntry, Position> = {
          rows: [],
          snapshot,
          synthetic: true,
          position: position(),
          checkpoint: checkpoint(),
          ready: active.cursor >= headCursor
        }
        // Stop the RPC before folding events, so a discarded batch cannot
        // move the fold ahead of the last applied cursor.
        const updates = rpc.SessionUpdates({ sessionId, afterCursor: active.cursor })
        return Stream.concat(
          Stream.succeed(start),
          (listLost ? updates.pipe(Stream.interruptWhen(listLost)) : updates).pipe(
            Stream.mapArrayEffect(
              Effect.fnUntraced(function* (events: readonly SessionUpdateEnvelope[]) {
                const writes = new Map<string, TranscriptEntry>()
                // Check the entire batch before mutating the fold so a gap
                // can't leave the in-memory transcript ahead of the adapter.
                let cursor = active.cursor
                for (const event of events) {
                  if (event.cursor <= cursor) continue
                  if (event.cursor !== cursor + 1) return yield* new CursorGap()
                  cursor = event.cursor
                }
                for (const event of events) {
                  for (const row of active.apply(event).finished) writes.set(row.id, row)
                }
                return [
                  {
                    rows: [...writes.values()],
                    position: position(),
                    checkpoint: checkpoint(),
                    ready: cursor >= headCursor
                  }
                ] as const
              })
            )
          )
        )
      })
    )
}

function summaries(rpc: Manager, after: SessionListCursor | undefined) {
  // A replacement store can start at a *lower* revision. Nothing sent before
  // caught_up belongs to the old cursor until we know which store sent it.
  const waiting = new Map<string, SessionSummary>()
  type ListBatch = Batch<SessionSummary, SessionListCursor | undefined>
  return rpc.SessionListUpdates(after ? { after } : {}).pipe(
    Stream.mapAccum(
      (): SessionListCursor | undefined => undefined,
      (
        position,
        event: SessionListUpdate
      ): readonly [SessionListCursor | undefined, readonly ListBatch[]] => {
        if (event.type === "unknown") return [position, []]
        if (event.type === "caught_up") {
          const rows = [...waiting.values()]
          waiting.clear()
          return [
            event.cursor,
            [
              {
                rows,
                snapshot: event.snapshot,
                position: event.cursor,
                ready: true,
                savePosition: true
              }
            ]
          ]
        }
        if (position === undefined) {
          waiting.set(event.session.id, event.session)
          return [undefined, []]
        }
        if (event.revision <= position.revision) return [position, []]
        const next = { storeId: position.storeId, revision: event.revision }
        return [next, [{ rows: [event.session], position: next, ready: true }]]
      }
    )
  )
}

function sessionList(runtime: Runtime, wrap?: WrapCollection, reconnect?: Store<number>) {
  return feed<SessionSummary, SessionListCursor | undefined>({
    runtime,
    wrap,
    id: "sessions",
    getKey: (row) => row.id,
    initial: undefined,
    makeSource: (seed) => (rpc, after) =>
      summaries(rpc, after ?? (Schema.is(SessionListCursor)(seed) ? seed : undefined)),
    reloadOnCommitFailure: true,
    reconnect
  })
}

export class PromptFailed extends Schema.TaggedError<
  PromptFailed,
  { readonly brand: unique symbol }
>()("PromptFailed", {
  idempotencyKey: Schema.String,
  cause: Schema.Unknown
}) {}

function sessionView(
  runtime: Runtime,
  sessionId: SessionId,
  list: ReturnType<typeof sessionList>,
  wrap?: WrapCollection,
  reconnect?: Store<number>
) {
  let retired = false
  let histories = 0
  const { collection: entries, state: progress } = feed<TranscriptEntry, Position>({
    runtime,
    wrap,
    id: "transcript:" + sessionId,
    getKey: (row) => row.id,
    initial: { history: 0, cursor: 0, inFlight: [], status: { plans: {} } },
    makeSource: (seed, rows) =>
      transcript(sessionId, seed, rows, () => ++histories, wrap ? list : undefined),
    reconnect,
    retired: () => retired
  })
  entries.once("status:cleaned-up", () => {
    retired = true
  })
  const state = store({
    status: progress.getSnapshot().status,
    transcript: progress.getSnapshot().position.status
  })
  progress.subscribe(() => {
    const { status, position } = progress.getSnapshot()
    const before = state.view.getSnapshot()
    if (before.status !== status || before.transcript !== position.status)
      state.set({ status, transcript: position.status })
  })
  const pending = store<readonly PendingAction[]>([])
  async function optimistic<A extends { readonly cursor: number }, E>(
    action: PendingAction,
    send: (rpc: Manager) => Effect.Effect<A, E>
  ) {
    // A persisting TanStack mutation can delay the very sync commit that
    // confirms it. Keep guesses separate and pin the feed until confirmation.
    const unavailable = () =>
      retired ||
      terminal(progress.getSnapshot().status) ||
      entries.status === "cleaned-up" ||
      entries.status === "error" ||
      entries.status === "crashed"
    if (unavailable()) throw new FeedUnavailable()
    const subscription = entries.subscribeChanges(() => {})
    let sent = false
    let accepted: A | undefined
    let lost = false
    // A cursor only counts in the fold it was seen in. A replacement store or
    // a regressed log starts a new fold, whose cursors say nothing about this
    // action. Cleanup resets the published position, so keep the evidence
    // from this fold until a reply arriving after cleanup tells us which
    // cursor to check.
    const initial = progress.getSnapshot().position
    let history = initial.history
    let observed = initial.cursor
    const confirmation = Promise.withResolvers<"confirmed" | "sent-but-unconfirmed">()
    const check = () => {
      if (unavailable()) lost = true
      const { history: current, cursor } = progress.getSnapshot().position
      if (!lost && current !== 0) {
        if (history === 0) history = current
        if (current === history) observed = Math.max(observed, cursor)
        else lost = true
      }
      if (!accepted) return
      if (observed >= accepted.cursor) confirmation.resolve("confirmed")
      else if (lost) confirmation.resolve("sent-but-unconfirmed")
    }
    // Stop waiting once the reply is in: a feed that keeps retrying, or that
    // reaches the cursor late, must not hold the action open.
    const timer = new AbortController()
    // Watch before dispatch: cleanup can happen while the reply is in flight.
    const unsubscribe = progress.subscribe(check)
    pending.set([...pending.view.getSnapshot(), action])
    try {
      const answer = await runtime.runPromise(
        Effect.gen(function* () {
          const rpc = yield* AgentManagerClient
          if (lost || unavailable()) return yield* new FeedUnavailable()
          sent = true
          return yield* send(rpc)
        })
      )
      accepted = answer
      check()
      runtime.runPromise(Effect.sleep(confirmationTimeout), { signal: timer.signal }).then(
        () => confirmation.resolve("sent-but-unconfirmed"),
        // Aborted once the action settles: nothing is left to resolve.
        () => {}
      )
      return { ...answer, confirmation: await confirmation.promise }
    } catch (cause) {
      if (sent && action.type === "pending_prompt")
        throw new PromptFailed({ idempotencyKey: action.key, cause })
      throw cause
    } finally {
      timer.abort()
      unsubscribe()
      pending.set(pending.view.getSnapshot().filter((item) => item !== action))
      notifySafely(() => subscription.unsubscribe())
    }
  }
  return {
    entries,
    state: state.view,
    progress,
    pending: pending.view,
    prompt: (input: Omit<Input<"PromptSession">, "sessionId">) => {
      const key = input.idempotencyKey ?? crypto.randomUUID()
      const payload = { ...input, sessionId, idempotencyKey: key }
      return optimistic(pendingPrompt(key, input.prompt, Date.now()), (rpc) =>
        rpc.PromptSession(payload)
      )
    },
    resolvePermission: (input: Input<"ResolvePermissionRequest">) =>
      optimistic({ type: "permission", input, timestamp: Date.now() }, (rpc) =>
        rpc.ResolvePermissionRequest(input)
      ),
    resolveQuestion: (input: Input<"ResolveQuestionRequest">) =>
      optimistic({ type: "question", input, timestamp: Date.now() }, (rpc) =>
        rpc.ResolveQuestionRequest(input)
      )
  }
}

export function clientFromRuntime(
  runtime: Runtime,
  wrap?: WrapCollection,
  reconnect?: Store<number>
) {
  const sessions = sessionList(runtime, wrap, reconnect)
  const views = new Map<SessionId, ReturnType<typeof sessionView>>()
  function session(id: SessionId) {
    const existing = views.get(id)
    if (existing) return existing
    const view = sessionView(runtime, id, sessions, wrap, reconnect)
    views.set(id, view)
    view.entries.once("status:cleaned-up", () => views.delete(id))
    return view
  }

  // There is no project feed yet. Serialize refreshes, coalescing requests
  // made while ListProjects is in progress into one more read.
  const refresh = store(undefined)
  const refreshProjects = () => refresh.set(undefined)
  const projects = feed<Project, null>({
    runtime,
    wrap,
    id: "projects",
    getKey: (row) => row.id,
    initial: null,
    makeSource: () => (rpc) =>
      Stream.callback<void>(
        (queue) => {
          const request = () => {
            Queue.offerUnsafe(queue, undefined)
          }
          return Effect.acquireRelease(
            Effect.sync(() => {
              request()
              return refresh.view.subscribe(request)
            }),
            (unsubscribe) => Effect.sync(unsubscribe)
          )
        },
        { bufferSize: 1, strategy: "sliding" }
      ).pipe(
        Stream.mapEffect(() => rpc.ListProjects({ includeRemoved: true })),
        Stream.map((rows) => ({ rows, position: null, ready: true, snapshot: true }))
      ),
    reloadOnCommitFailure: true,
    reconnect
  })
  function call<A, E>(send: (rpc: Manager) => Effect.Effect<A, E>, signal?: AbortSignal) {
    return runtime.runPromise(
      Effect.gen(function* () {
        const rpc = yield* AgentManagerClient
        return yield* send(rpc)
      }),
      { signal }
    )
  }
  return {
    projects: projects.collection,
    projectState: projects.state,
    refreshProjects,
    sessions: sessions.collection,
    listState: sessions.state,
    session,
    async cleanup() {
      await Promise.all([
        projects.collection.cleanup(),
        sessions.collection.cleanup(),
        ...Array.from(views.values(), (view) => view.entries.cleanup())
      ])
    },
    createSession: (input: Input<"CreateSession">) => call((rpc) => rpc.CreateSession(input)),
    closeSession: (input: Input<"CloseSession">) => call((rpc) => rpc.CloseSession(input)),
    renameSession: (input: Input<"RenameSession">) => call((rpc) => rpc.RenameSession(input)),
    setSessionConfig: (input: Input<"SetSessionConfig">) =>
      call((rpc) => rpc.SetSessionConfig(input)),
    cancelSession: (input: Input<"CancelSession">) => call((rpc) => rpc.CancelSession(input)),
    removeSessionWorktree: (input: Input<"RemoveSessionWorktree">) =>
      call((rpc) => rpc.RemoveSessionWorktree(input)),
    registerProject: async (input: Input<"RegisterProject">) => {
      const project = await call((rpc) => rpc.RegisterProject(input))
      refreshProjects()
      return project
    },
    removeProject: async (input: Input<"RemoveProject">) => {
      await call((rpc) => rpc.RemoveProject(input))
      refreshProjects()
    },
    getAgentOptions: (input: Input<"GetAgentOptions">, signal?: AbortSignal) =>
      call((rpc) => rpc.GetAgentOptions(input), signal),
    getAgentDefaults: (input: Input<"GetAgentDefaults">, signal?: AbortSignal) =>
      call((rpc) => rpc.GetAgentDefaults(input), signal),
    setAgentDefaultMode: (input: Input<"SetAgentDefaultMode">) =>
      call((rpc) => rpc.SetAgentDefaultMode(input)),
    getAgentStatus: (input: Input<"GetAgentStatus">, signal?: AbortSignal) =>
      call((rpc) => rpc.GetAgentStatus(input), signal)
  }
}

export function createClient<E>(
  options: AgentManagerOptions<E>,
  wrap?: WrapCollection,
  layer: (
    options: AgentManagerOptions<E>
  ) => Layer.Layer<AgentManagerClient> = AgentManagerClient.layer
) {
  const reconnect = store(0)
  const connection = store<Connection>({ status: "connecting" })
  const runtime = ManagedRuntime.make(
    layer({
      ...options,
      onConnection(next) {
        const previous = connection.view.getSnapshot()
        connection.set(next)
        if (
          next.status === "live" &&
          previous.status !== "connecting" &&
          previous.status !== "live"
        ) {
          reconnect.set(reconnect.view.getSnapshot() + 1)
          client.refreshProjects()
        }
        notifySafely(() => options.onConnection?.(next))
      }
    })
  )
  const client = clientFromRuntime(runtime, wrap, reconnect.view)
  return {
    ...client,
    connection: connection.view,
    async dispose() {
      try {
        await client.cleanup()
      } finally {
        await runtime.dispose()
      }
    }
  }
}
