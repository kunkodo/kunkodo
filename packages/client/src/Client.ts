import {
  Checkout,
  PermissionOutcome,
  Plan,
  QuestionOutcome,
  SessionConfig,
  SessionState,
  type Project,
  type FirstPrompt,
  type SessionId,
  type SessionSummary,
  SessionListCursor,
  type SessionListUpdate,
  type SessionUpdateEnvelope,
  UserMessageId
} from "@kunkodo/protocol"
import { Effect, Layer, ManagedRuntime, Option, Queue, Schema, Stream } from "effect"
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
  feed,
  store,
  type Batch,
  type WrapCollection
} from "./Feed.ts"
import { CoordinatorClient, type CoordinatorOptions } from "./CoordinatorClient.ts"
import { checkerSettingsClient } from "./CheckerSettingsClient.ts"
import { workflowsClient, writeTokensClient } from "./WorkflowsClient.ts"
import { workstreamClientFromRuntime } from "./WorkstreamClient.ts"
import { notifySafely } from "./notifySafely.ts"
import { RetryNow } from "./RetryNow.ts"
import {
  pendingPrompt,
  permissionEntryId,
  questionEntryId,
  Transcript,
  userMessageEntryId,
  type PendingPromptEntry,
  type TranscriptEntry,
  type TranscriptStatus
} from "./Transcript.ts"

type Manager = typeof AgentManagerClient.Service
type Runtime = ManagedRuntime.ManagedRuntime<AgentManagerClient, never>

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
  readonly cursor: number
  readonly status: TranscriptStatus
  readonly inFlight: readonly TranscriptEntry[]
  readonly remote?: true
}

/** The transcript confirmation wait and the checker settings save limit. */
const actionTimeout = "15 seconds"

// The cache holds decoded values, including the protocol's open unions.
// Version 2 folds event-origin prompts into event rows. Replay earlier
// checkpoints to recover the origin the old fold did not keep.
const transcriptProjection = 3
const sessionListProjection = 2
const isCheckpoint = Schema.is(
  Schema.Struct({
    projection: Schema.Literal(transcriptProjection),
    storeId: Schema.NonEmptyString,
    remote: Schema.optionalKey(Schema.Literal(true)),
    cursor: Schema.Natural,
    head: Schema.Natural,
    status: Schema.Struct({
      cuts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Natural)),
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

function transcript(
  sessionId: SessionId,
  seed: unknown,
  rows: Iterable<TranscriptEntry>,
  list?: ReturnType<typeof sessionList>
) {
  let log: Transcript | undefined
  let storeId: string | undefined
  let remoteSource = false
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
        const source = yield* (listLost ? Effect.raceFirst(getHead, listLost) : getHead).pipe(
          Effect.map(({ headCursor }) => ({
            headCursor,
            id: currentStore,
            remote: false,
            updates: (afterCursor: number) => rpc.SessionUpdates({ sessionId, afterCursor })
          })),
          Effect.catchTag(
            "SessionNotFound",
            Effect.fnUntraced(function* (missing) {
              // A failed connection cannot establish which machine owns a session.
              const found = yield* Effect.serviceOption(CoordinatorClient)
              if (Option.isNone(found)) return yield* missing
              const coordinator = found.value
              const { headCursor, changeLogId } = yield* coordinator.ReadTranscript({
                sessionId,
                limit: 0
              })
              return {
                headCursor,
                id: changeLogId,
                remote: true,
                updates: (afterCursor: number) =>
                  coordinator.TranscriptUpdates({ sessionId, afterCursor })
              }
            })
          )
        )
        const { headCursor, remote } = source
        let snapshot = false
        if (!log || remote !== remoteSource || source.id !== storeId || log.cursor > headCursor) {
          storeId = source.id
          remoteSource = remote
          const resume =
            !log &&
            isCheckpoint(seed) &&
            seed.remote === (remote ? true : undefined) &&
            seed.storeId === storeId &&
            seed.cursor <= seed.head &&
            seed.head <= headCursor
          log = resume ? Transcript.from(seed, rows) : new Transcript()
          snapshot = !resume
        }
        const active = log
        const checkpoint = () => ({
          ...active.checkpoint(),
          storeId,
          ...(remote ? { remote: true as const } : {}),
          projection: transcriptProjection
        })
        const position = () => ({
          cursor: active.cursor,
          status: active.status,
          inFlight: active.inFlight,
          ...(remote ? { remote: true as const } : {})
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
        const updates = source.updates(active.cursor)
        return Stream.concat(
          Stream.succeed(start),
          (!remote && listLost ? updates.pipe(Stream.interruptWhen(listLost)) : updates).pipe(
            Stream.mapArrayEffect(
              Effect.fnUntraced(function* (
                events: readonly (SessionUpdateEnvelope & { readonly cut?: number | null })[]
              ) {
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
                savePosition: true,
                checkpoint: { projection: sessionListProjection, cursor: event.cursor }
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
        return [
          next,
          [
            {
              rows: [event.session],
              position: next,
              ready: true,
              checkpoint: { projection: sessionListProjection, cursor: next }
            }
          ]
        ]
      }
    )
  )
}

// Refresh summaries cached by clients that did not keep the checker role.
const isSessionListCheckpoint = Schema.is(
  Schema.Struct({
    projection: Schema.Literal(sessionListProjection),
    cursor: SessionListCursor
  })
)

function sessionList(runtime: Runtime, wrap?: WrapCollection, reconnect?: Store<number>) {
  return feed<SessionSummary, SessionListCursor | undefined, Manager, AgentManagerClient>({
    runtime,
    service: AgentManagerClient,
    wrap,
    id: "sessions",
    getKey: (row) => row.id,
    initial: undefined,
    makeSource: (seed) => (rpc, after) =>
      summaries(rpc, after ?? (isSessionListCheckpoint(seed) ? seed.cursor : undefined)),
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
  const { collection: entries, state: progress } = feed<
    TranscriptEntry,
    Position,
    Manager,
    AgentManagerClient
  >({
    runtime,
    service: AgentManagerClient,
    wrap,
    id: "transcript:" + sessionId,
    getKey: (row) => row.id,
    initial: { cursor: 0, inFlight: [], status: { plans: {} } },
    makeSource: (seed, rows) => transcript(sessionId, seed, rows, wrap ? list : undefined),
    reconnect,
    retired: () => retired
  })
  entries.once("status:cleaned-up", () => {
    retired = true
  })
  const state = store({
    status: progress.getSnapshot().status,
    transcript: progress.getSnapshot().position.status,
    readOnly: progress.getSnapshot().position.remote === true
  })
  progress.subscribe(() => {
    const { status, position } = progress.getSnapshot()
    const before = state.view.getSnapshot()
    const readOnly = position.remote === true
    if (
      before.status !== status ||
      before.transcript !== position.status ||
      before.readOnly !== readOnly
    )
      state.set({ status, transcript: position.status, readOnly })
  })
  const pending = store<readonly PendingAction[]>([])
  // The view can no longer show an action's update.
  const gone = () =>
    retired ||
    entries.status === "cleaned-up" ||
    entries.status === "error" ||
    entries.status === "crashed" ||
    progress.getSnapshot().status === "failed" ||
    progress.getSnapshot().status === "missing" ||
    progress.getSnapshot().position.remote === true
  async function optimistic<A, E>(
    action: PendingAction,
    send: (rpc: Manager) => Effect.Effect<A, E>,
    /** Whether the transcript shows this action's own update. */
    shows: (answer: A) => boolean
  ) {
    // A persisting TanStack mutation can delay the very sync commit that
    // confirms it. Keep guesses separate and pin the feed until confirmation.
    if (gone() || progress.getSnapshot().status === "stopped") throw new FeedUnavailable()
    let accepted: { readonly answer: A } | undefined
    let sent = false
    const confirmation = Promise.withResolvers<"confirmed" | "sent-but-unconfirmed">()
    // Only the action's own update confirms it: a cursor number says nothing
    // about which store or log it counts in. Anything that ends the wait
    // otherwise leaves the action unconfirmed. A promise resolves once.
    const check = () => {
      if (!accepted) return
      if (shows(accepted.answer)) confirmation.resolve("confirmed")
      else if (gone()) confirmation.resolve("sent-but-unconfirmed")
    }
    // Watch before dispatch: the update, or cleanup, can come before the reply.
    const subscription = entries.subscribeChanges(check)
    const unwatchStatus = entries.on("status:change", check)
    const unwatchFeed = progress.subscribe(check)
    const timer = new AbortController()
    pending.set([...pending.view.getSnapshot(), action])
    try {
      const answer = await runtime.runPromise(
        Effect.gen(function* () {
          const rpc = yield* AgentManagerClient
          if (gone()) return yield* new FeedUnavailable()
          sent = true
          return yield* send(rpc)
        })
      )
      accepted = { answer }
      check()
      // The bound, and also the end of waiting when the runtime is disposed
      // or the timer interrupted.
      const unconfirmed = () => confirmation.resolve("sent-but-unconfirmed")
      runtime
        .runPromise(Effect.sleep(actionTimeout), { signal: timer.signal })
        .then(unconfirmed, unconfirmed)
      return { ...answer, confirmation: await confirmation.promise }
    } catch (cause) {
      if (sent && action.type === "pending_prompt")
        throw new PromptFailed({ idempotencyKey: action.key, cause })
      throw cause
    } finally {
      timer.abort()
      unwatchFeed()
      unwatchStatus()
      pending.set(pending.view.getSnapshot().filter((item) => item !== action))
      notifySafely(() => subscription.unsubscribe())
    }
  }
  // An answer is confirmed by its request's resolution at the cursor the call
  // returned, with the outcome it sent: a restored log can resolve the same
  // request otherwise, as cancelled, at the same cursor.
  const permissionResolved = (input: Input<"ResolvePermissionRequest">, cursor: number) => {
    const entry = entries.get(permissionEntryId(input.requestId))
    return (
      entry?.type === "permission" &&
      entry.resolution?.cursor === cursor &&
      samePermissionOutcome(entry.resolution.outcome, input.outcome)
    )
  }
  const questionResolved = (input: Input<"ResolveQuestionRequest">, cursor: number) => {
    const entry = entries.get(questionEntryId(input.requestId))
    return (
      entry?.type === "question" &&
      entry.resolution?.cursor === cursor &&
      sameQuestionOutcome(entry.resolution.outcome, input.outcome)
    )
  }
  return {
    entries,
    state: state.view,
    progress,
    pending: pending.view,
    prompt: (input: Omit<Input<"PromptSession">, "sessionId">) => {
      const key = input.idempotencyKey ?? crypto.randomUUID()
      const payload = { ...input, sessionId, idempotencyKey: key }
      return optimistic(
        pendingPrompt(key, input.prompt, Date.now()),
        (rpc) => rpc.PromptSession(payload),
        ({ messageId }) => entries.get(userMessageEntryId(messageId))?.type === "user_message"
      )
    },
    resolvePermission: (input: Input<"ResolvePermissionRequest">) =>
      optimistic(
        { type: "permission", input, timestamp: Date.now() },
        (rpc) => rpc.ResolvePermissionRequest(input),
        ({ cursor }) => permissionResolved(input, cursor)
      ),
    resolveQuestion: (input: Input<"ResolveQuestionRequest">) =>
      optimistic(
        { type: "question", input, timestamp: Date.now() },
        (rpc) => rpc.ResolveQuestionRequest(input),
        ({ cursor }) => questionResolved(input, cursor)
      )
  }
}

const samePermissionOutcome = Schema.toEquivalence(PermissionOutcome)
const sameQuestionOutcome = Schema.toEquivalence(QuestionOutcome)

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
  const projects = feed<Project, null, Manager, AgentManagerClient>({
    runtime,
    service: AgentManagerClient,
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
  const workflows = workflowsClient(runtime, wrap, reconnect)
  const {
    start: _start,
    cleanup: stopWriteTokens,
    ...writeTokens
  } = writeTokensClient(runtime, reconnect)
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
    ...checkerSettingsClient(
      (signal) => call((rpc) => rpc.GetCheckerSettings({}), signal),
      (change) => call((rpc) => rpc.SetCheckerSettings(change).pipe(Effect.timeout(actionTimeout)))
    ),
    projects: projects.collection,
    projectState: projects.state,
    refreshProjects,
    sessions: sessions.collection,
    listState: sessions.state,
    session,
    workflows,
    /** Read while a view is open (`open`), apart from the Coordinator's tokens. */
    writeTokens,
    async cleanup() {
      stopWriteTokens()
      await Promise.all([
        workflows.cleanup(),
        projects.collection.cleanup(),
        sessions.collection.cleanup(),
        ...Array.from(views.values(), (view) => view.entries.cleanup())
      ])
    },
    createSession: (input: Input<"CreateSession"> & { readonly firstPrompt: FirstPrompt }) =>
      call((rpc) => rpc.CreateSession(input)),
    /** One session, as the Agent Manager has it now, whatever the list says yet. */
    getSession: (input: Input<"GetSession">, signal?: AbortSignal) =>
      call((rpc) => rpc.GetSession(input), signal),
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

function watchConnection<E>(options: AgentManagerOptions<E>) {
  const epoch = store(0)
  const connection = store<Connection>({ status: "connecting" })
  const retryNow = options.retryNow ?? new RetryNow()
  const outcomes = new Set<(next: Connection) => void>()
  let closed = false
  return {
    epoch: epoch.view,
    connection: connection.view,
    options: {
      ...options,
      retryNow,
      onConnection(next: Connection) {
        const previous = connection.view.getSnapshot()
        connection.set(next)
        const waiting = [...outcomes]
        outcomes.clear()
        for (const settle of waiting) settle(next)
        if (
          next.status === "live" &&
          previous.status !== "connecting" &&
          previous.status !== "live"
        )
          epoch.set(epoch.view.getSnapshot() + 1)
        notifySafely(() => options.onConnection?.(next))
      }
    },
    reconnect(): Promise<Connection> {
      const now = connection.view.getSnapshot()
      if (closed || now.status === "live" || now.status === "revoked") return Promise.resolve(now)
      return new Promise((resolve) => {
        outcomes.add(resolve)
        retryNow.now()
      })
    },
    close() {
      closed = true
      for (const settle of outcomes) settle(connection.view.getSnapshot())
      outcomes.clear()
    }
  }
}

/**
 * The page's clients of both local services: the Agent Manager's and the
 * Workstream Coordinator's, each with its own connection state. Every host
 * gives both (workstream-coordinator-core 0027). `layer` and
 * `coordinatorLayer` stand in for the transports in tests.
 */
export function createClient<E, CoError = never>(
  options: AgentManagerOptions<E> & { readonly coordinator: CoordinatorOptions<CoError> },
  wrap?: WrapCollection,
  layer: (
    options: AgentManagerOptions<E>
  ) => Layer.Layer<AgentManagerClient> = AgentManagerClient.layer,
  coordinatorLayer: (
    options: CoordinatorOptions<CoError>
  ) => Layer.Layer<CoordinatorClient> = CoordinatorClient.layer
) {
  const { coordinator: coordinatorOptions, ...managerOptions } = options
  const manager = watchConnection(managerOptions)
  const managerLayer = layer(manager.options)
  const makeManager = (runtime: Runtime) => {
    const client = clientFromRuntime(runtime, wrap, manager.epoch)
    const unsubscribe = manager.epoch.subscribe(client.refreshProjects)
    return {
      ...client,
      connection: manager.connection,
      reconnect: manager.reconnect,
      async dispose() {
        unsubscribe()
        manager.close()
        try {
          await client.cleanup()
        } finally {
          await runtime.dispose()
        }
      }
    }
  }

  const link = watchConnection(coordinatorOptions)
  const runtime = ManagedRuntime.make(Layer.merge(managerLayer, coordinatorLayer(link.options)))
  const client = makeManager(runtime)
  const target = coordinatorOptions.target ?? {
    address: new URL(coordinatorOptions.url).origin.replace(/^ws/, "http")
  }
  const coordinator = workstreamClientFromRuntime(runtime, wrap, link.epoch, {
    ...(target.machineId === undefined ? {} : { machineId: target.machineId }),
    hasSession: (id) =>
      client.listState.getSnapshot().status === "live" && client.sessions.base.has(id),
    listState: client.listState,
    verifySession: (sessionId, signal) => client.getSession({ sessionId }, signal)
  })
  return {
    ...client,
    coordinator: {
      ...coordinator,
      target,
      canStart: target.machineId === undefined,
      connection: link.connection,
      reconnect: link.reconnect
    },
    async dispose() {
      link.close()
      try {
        await coordinator.cleanup()
      } finally {
        await client.dispose()
      }
    }
  }
}
