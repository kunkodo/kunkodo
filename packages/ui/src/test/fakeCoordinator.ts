// A Workstream Coordinator that is not there, for tests and stories only: the
// real client (`workstreamClientFromRuntime`, with its pending actions and
// confirmation by the feed) over an in-memory change log that answers the
// client RPC group as the Coordinator does.
import {
  type Connection,
  CoordinatorClient,
  type Store,
  type WrapCollection,
  workstreamClientFromRuntime
} from "@kunkodo/client"
import {
  type Attachment,
  type Change,
  type ChangeEnvelope,
  ClientCoordinatorRpcs,
  type Entry,
  EntryId,
  EventId,
  EventDeliveryConflict,
  EventNotFound,
  type EventRecord,
  ForgeItemNotRecognised,
  type ForgeItemMetadata,
  forgeItemRefOf,
  type SessionId,
  type SessionSummary,
  SubscriptionId,
  SubscriptionNotFound,
  type Subscription,
  type SubscriptionTarget,
  IdempotencyKeyReused,
  type Integration,
  type HostWithoutToken,
  ReviewConflict,
  SessionNotAttached,
  SessionNotFound,
  StoreError,
  type Workflow,
  type WorkflowVersion,
  type Workstream,
  WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Cause, Effect, Layer, ManagedRuntime, Queue, Stream } from "effect"
import { type Rpc, RpcClientError, type RpcGroup, RpcTest } from "effect/rpc"
import { Socket } from "effect/socket"
import { now } from "./fixtures.ts"
import { settable } from "./fakeClient.ts"

type Handlers = {
  [R in RpcGroup.Rpcs<typeof ClientCoordinatorRpcs> as R["_tag"]]: Rpc.ToHandlerFn<R, never>
}
export type CoordinatorHandlers = Partial<Handlers>
type Coordinator = typeof CoordinatorClient.Service

/** A UUIDv7-shaped id whose last digits are `n`. */
const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`

export const workstreamId = (n: number) => WorkstreamId.make(uuid("01a28002", n))
export const entryId = (n: number) => EntryId.make(uuid("01a28003", n))

export const workstream = (n: number, fields: Partial<Workstream> = {}): Workstream => ({
  id: workstreamId(n),
  title: `Workstream ${n}`,
  brief: "",
  stage: "active",
  links: [],
  createdAt: now - 7_200_000 + n,
  updatedAt: now - 7_200_000 + n,
  ...fields
})

export interface FakeCoordinatorOptions {
  readonly workflowVersions?: ReadonlyArray<{
    readonly workflow: Workflow
    readonly version: WorkflowVersion
  }>
  readonly workstreams?: ReadonlyArray<Workstream>
  /** In log order. */
  readonly entries?: ReadonlyArray<Entry>
  readonly attachments?: ReadonlyArray<Attachment>
  readonly subscriptions?: ReadonlyArray<Subscription>
  /** How each event recorded is delivered; by its session, when a function. */
  readonly eventDelivery?:
    | EventRecord["delivery"]
    | ((sessionId: SessionId) => EventRecord["delivery"])
  /** Events recorded already, after the subscriptions, such as a forge change's. */
  readonly events?: ReadonlyArray<EventRecord>
  /** What the Coordinator last read of forge items, after the events. */
  readonly forgeItems?: ReadonlyArray<ForgeItemMetadata>
  readonly integrations?: readonly Integration[]
  readonly hostsWithoutToken?: readonly HostWithoutToken[]
  readonly connection?: Connection
  /** Calls that answer otherwise than the in-memory Coordinator, such as one held or refused. */
  readonly handlers?: CoordinatorHandlers
  /** Client-side calls in place of the real ones, such as one whose reply is lost. */
  readonly intercept?: (rpc: Coordinator) => Partial<Coordinator>
  /**
   * Calls whose write lands just as the feeds drop: the answer comes, and the
   * feed shows the write only once it has reconnected, so the client can say
   * only that it was sent.
   */
  readonly dropFeedsOn?: ReadonlyArray<keyof Handlers>
}

const engineer = { type: "person", name: "Engineer" } as const
const offline = () => new StoreError({ message: "offline" })
const hostKey = ({ provider, host }: HostWithoutToken) => JSON.stringify([provider, host])

/** An in-memory Coordinator's change log, and the client RPC group's answers from it. */
export const coordinatorStore = (
  options: FakeCoordinatorOptions = {},
  sessions: readonly SessionSummary[] = []
) => {
  const log: ChangeEnvelope[] = []
  const listeners = new Set<Queue.Enqueue<ChangeEnvelope, StoreError>>()
  const workstreams = new Map<string, Workstream>()
  const attachments = new Map<string, Attachment>()
  const subscriptions = new Map<string, { subscription: Subscription; cursor: number }>()
  const events = new Map<string, { record: EventRecord; cursor: number }>()
  const integrations = new Map((options.integrations ?? []).map((row) => [hostKey(row), row]))
  const answers = new Map<string, { readonly call: string; readonly answer: unknown }>()
  let ids = 1000
  // Unreachable: the feeds stay as they were, never live, until it is back.
  let unreachable = options.connection !== undefined && options.connection.status !== "live"
  // Whether a feed has tried to read since the Coordinator went, and who waits for one.
  let triedWhileAway = false
  const awaitingTry = new Set<() => void>()
  const tried = () => {
    triedWhileAway = true
    for (const wake of awaitingTry) wake()
    awaitingTry.clear()
  }
  const at = () => now + log.length * 1000

  const append = (change: Change) => {
    const cursor = log.length + 1
    const envelope = { cursor, timestamp: at(), change }
    log.push(envelope)
    if (change.type === "workstream") workstreams.set(change.workstream.id, change.workstream)
    if (change.type === "session_attached")
      attachments.set(change.attachment.sessionId, change.attachment)
    if (change.type === "session_detached") attachments.delete(change.sessionId)
    if (change.type === "subscription")
      subscriptions.set(change.subscription.id, { subscription: change.subscription, cursor })
    if (change.type === "event") events.set(change.record.id, { record: change.record, cursor })
    for (const listener of listeners) Queue.offerUnsafe(listener, envelope)
    return cursor
  }
  for (const { workflow, version } of options.workflowVersions ?? [])
    append({ type: "workflow_version", workflow, version })
  for (const row of options.workstreams ?? []) append({ type: "workstream", workstream: row })
  for (const entry of options.entries ?? []) append({ type: "entry", entry })
  for (const attachment of options.attachments ?? [])
    append({ type: "session_attached", attachment })

  const addSubscription = (
    sessionId: SessionSummary["id"],
    target: SubscriptionTarget,
    createdBy: Subscription["createdBy"],
    ended?: Subscription["ended"]
  ) => {
    const subscription: Subscription = {
      id: SubscriptionId.make(uuid("01a28005", ++ids)),
      subscriber: { type: "session", sessionId },
      target,
      createdBy,
      createdAt: at(),
      ...(ended === undefined ? {} : { ended })
    }
    return { subscription, cursor: append({ type: "subscription", subscription }) }
  }
  if (options.subscriptions !== undefined) {
    for (const subscription of options.subscriptions) append({ type: "subscription", subscription })
  } else {
    for (const entry of options.entries ?? []) {
      if (entry.body.type !== "decision" || !entry.session) continue
      const session = sessions.find(({ id }) => id === entry.session!.id)
      if (session?.checker !== undefined) continue
      addSubscription(
        entry.session.id,
        { type: "decision", decisionId: entry.id, workstreamId: entry.workstreamId },
        entry.author,
        session?.closedAt === undefined
          ? undefined
          : { at: session.closedAt, reason: "session_closed" }
      )
    }
  }

  for (const record of options.events ?? []) append({ type: "event", record })
  for (const metadata of options.forgeItems ?? []) append({ type: "forge_item", metadata })

  const tellSubscribers = (entry: Entry, through: number) => {
    const { body, workstreamId: sourceWorkstream, author } = entry
    let cursor = through
    for (const { subscription } of subscriptions.values()) {
      const { id, subscriber, target, ended } = subscription
      if (
        ended ||
        subscriber.type !== "session" ||
        target.type !== "decision" ||
        target.workstreamId !== sourceWorkstream
      )
        continue
      const { decisionId } = target
      const about = { decisionId, workstreamId: sourceWorkstream, author }
      const event =
        body.type === "review" && body.verdict === "dispute" && body.targets.includes(decisionId)
          ? ({ type: "decision_disputed", ...about, reason: body.text } as const)
          : body.type === "decision" && body.supersedes.includes(decisionId)
            ? ({
                type: "decision_superseded",
                ...about,
                newDecisionId: entry.id,
                choice: body.choice
              } as const)
            : undefined
      if (!event) continue
      const record: EventRecord = {
        id: EventId.make(uuid("01a28006", ++ids)),
        subscriptionId: id,
        subscriber,
        sourceEntryId: entry.id,
        createdAt: at(),
        event,
        delivery: (typeof options.eventDelivery === "function"
          ? options.eventDelivery(subscriber.sessionId)
          : options.eventDelivery) ?? { type: "delivered", at: at() }
      }
      cursor = append({ type: "event", record })
    }
    return cursor
  }

  /** Answers a repeated key as the first call did (`IdempotencyKeyReused` for another call). */
  const once = <A, E>(call: string, key: string, write: () => Effect.Effect<A, E>) =>
    Effect.suspend((): Effect.Effect<A, E | IdempotencyKeyReused> => {
      const earlier = answers.get(key)
      if (earlier !== undefined)
        return earlier.call === call
          ? Effect.succeed(earlier.answer as A)
          : Effect.fail(new IdempotencyKeyReused({ operation: call }))
      return Effect.tap(write(), (answer) => Effect.sync(() => answers.set(key, { call, answer })))
    })

  const found = (id: WorkstreamId) => {
    const row = workstreams.get(id)
    return row === undefined
      ? Effect.fail(new WorkstreamNotFound({ workstreamId: id }))
      : Effect.succeed(row)
  }

  const handlers: Handlers = {
    ExportWorkstream: () => Effect.die("Not faked"),
    RecordSoloWorkflowExportPins: () => Effect.die("Not faked"),
    ImportWorkstreamPage: () => Effect.die("Not faked"),
    FinishWorkstreamImport: () => Effect.die("Not faked"),
    CancelWorkstreamImport: () => Effect.die("Not faked"),
    Health: () => Effect.die("Not faked"),
    Shutdown: () => Effect.die("Not faked"),
    ListMembers: () => Effect.succeed({ members: [], machines: [] }),
    Invite: () => Effect.die("Not faked"),
    WithdrawInvitation: () => Effect.die("Not faked"),
    ChangeMemberRole: () => Effect.die("Not faked"),
    RevokeMachine: () => Effect.die("Not faked"),
    RevokeMember: () => Effect.die("Not faked"),
    RenameSelf: () => Effect.die("Not faked"),
    ReadTranscript: ({ sessionId }) => Effect.fail(new SessionNotFound({ sessionId })),
    TranscriptUpdates: ({ sessionId }) => Stream.fail(new SessionNotFound({ sessionId })),
    Subscribe: ({ sessionId, target, idempotencyKey }) =>
      once("Subscribe", idempotencyKey, () =>
        Effect.gen(function* () {
          if (target.type === "decision") return addSubscription(sessionId, target, engineer)
          // Read with the Jira sites of its tokens, as the Coordinator reads it.
          const item = forgeItemRefOf(target.url, {
            has: (host) =>
              [...integrations.values()].some((row) => row.provider === "jira" && row.host === host)
          })
          if (item === undefined) return yield* new ForgeItemNotRecognised({ url: target.url })
          return addSubscription(
            sessionId,
            { type: "forge_item", workstreamId: target.workstreamId, item },
            engineer
          )
        })
      ),
    Unsubscribe: ({ subscriptionId, idempotencyKey }) =>
      once("Unsubscribe", idempotencyKey, () =>
        Effect.gen(function* () {
          const result = subscriptions.get(subscriptionId)
          if (result === undefined) return yield* new SubscriptionNotFound({ subscriptionId })
          if (result.subscription.ended) return result
          const subscription = {
            ...result.subscription,
            ended: { at: at(), reason: "removed" }
          } as const
          return { subscription, cursor: append({ type: "subscription", subscription }) }
        })
      ),
    DismissEvent: ({ eventId, idempotencyKey }) =>
      once("DismissEvent", idempotencyKey, () =>
        Effect.gen(function* () {
          const result = events.get(eventId)
          if (result === undefined) return yield* new EventNotFound({ eventId })
          const { type } = result.record.delivery
          if (type === "dismissed") return result
          if (type !== "undelivered")
            return yield* new EventDeliveryConflict({ eventId, delivery: type })
          const record = {
            ...result.record,
            delivery: { type: "dismissed", at: at(), by: engineer }
          } as const
          return { record, cursor: append({ type: "event", record }) }
        })
      ),
    SetForgeToken: ({ provider, host }) =>
      Effect.sync(() => {
        const integration: Integration = {
          provider,
          host,
          login: "engineer",
          status: { type: "ok" },
          lastPolledAt: null,
          rateLimitRemaining: null
        }
        integrations.set(hostKey(integration), integration)
        return { integration }
      }),
    RemoveForgeToken: (key) =>
      Effect.sync(() => {
        integrations.delete(hostKey(key))
        return {}
      }),
    ListWorkflows: () => Effect.die("Not faked"),
    GetWorkflow: () => Effect.die("Not faked"),
    ListIntegrations: () =>
      Effect.sync(() => ({
        integrations: [...integrations.values()],
        hostsWithoutToken: (options.hostsWithoutToken ?? []).filter(
          (host) => !integrations.has(hostKey(host))
        )
      })),
    ListWorkstreams: () => Effect.sync(() => ({ workstreams: [...workstreams.values()] })),
    GetWorkstream: ({ workstreamId: id }) =>
      Effect.map(found(id), (row) => ({
        workstream: row,
        sessions: [...attachments.values()].filter((a) => a.workstreamId === id)
      })),
    ListEntries: ({ workstreamId: id }) =>
      Effect.map(found(id), () => ({
        entries: log.flatMap(({ change }) =>
          change.type === "entry" && change.entry.workstreamId === id ? [change.entry] : []
        )
      })),
    FindSessionWorkstream: ({ sessionId }) =>
      Effect.sync(() => {
        const attachment = attachments.get(sessionId)
        return {
          workstream: attachment === undefined ? null : workstreams.get(attachment.workstreamId)!
        }
      }),
    CreateWorkstream: ({ idempotencyKey, ...fields }) =>
      once("CreateWorkstream", idempotencyKey, () =>
        Effect.sync(() => {
          const row: Workstream = {
            id: workstreamId(++ids),
            brief: "",
            stage: "backlog",
            links: [],
            ...fields,
            createdAt: at(),
            updatedAt: at()
          }
          return { workstream: row, cursor: append({ type: "workstream", workstream: row }) }
        })
      ),
    UpdateWorkstream: ({ idempotencyKey, workstreamId: id, ...fields }) =>
      once("UpdateWorkstream", idempotencyKey, () =>
        Effect.map(found(id), (before) => {
          const row = { ...before, ...fields, updatedAt: at() }
          return { workstream: row, cursor: append({ type: "workstream", workstream: row }) }
        })
      ),
    WriteEntry: ({ idempotencyKey, workstreamId: id, entry: body, seenThrough, tellAgent }) =>
      once("WriteEntry", idempotencyKey, () =>
        Effect.flatMap(found(id), () => {
          // As the store: a review that a person's later review overtook.
          if (body.type === "review" && seenThrough !== undefined) {
            const overtaken = body.targets.filter((target) =>
              log.some(
                ({ cursor, change }) =>
                  cursor > seenThrough &&
                  change.type === "entry" &&
                  change.entry.author.type === "person" &&
                  change.entry.body.type === "review" &&
                  change.entry.body.targets.includes(target)
              )
            )
            if (overtaken.length > 0)
              return Effect.fail(new ReviewConflict({ decisionIds: overtaken }))
          }
          const entry: Entry = {
            id: entryId(++ids),
            workstreamId: id,
            author: engineer,
            createdAt: at(),
            body
          }
          const cursor = append({ type: "entry", entry })
          return Effect.succeed({
            entry,
            cursor: tellAgent ? tellSubscribers(entry, cursor) : cursor
          })
        })
      ),
    AttachSession: ({ idempotencyKey, sessionId, workstreamId: id }) =>
      once("AttachSession", idempotencyKey, () =>
        Effect.map(found(id), () => {
          const before = attachments.get(sessionId)
          const attachment = { sessionId, workstreamId: id, attachedAt: at() }
          return {
            attachment,
            cursor: append({
              type: "session_attached",
              attachment,
              ...(before === undefined ? {} : { movedFrom: before.workstreamId })
            })
          }
        })
      ),
    DetachSession: ({ idempotencyKey, sessionId }) =>
      once("DetachSession", idempotencyKey, () =>
        Effect.suspend(() => {
          const before = attachments.get(sessionId)
          if (before === undefined) return Effect.fail(new SessionNotAttached({ sessionId }))
          return Effect.succeed({
            cursor: append({
              type: "session_detached",
              sessionId,
              workstreamId: before.workstreamId
            })
          })
        })
      ),
    // While it is gone, every read fails, as a dropped socket does, so that
    // the feeds back off and try again until it is back.
    ReadChanges: ({ afterCursor = 0, limit }) =>
      Effect.suspend(() =>
        unreachable
          ? Effect.andThen(Effect.sync(tried), Effect.fail(offline()))
          : Effect.succeed({
              headCursor: log.length,
              changes: log.slice(afterCursor, afterCursor + limit)
            })
      ),
    Changes: ({ afterCursor = 0 }) =>
      Stream.callback<ChangeEnvelope, StoreError>((queue) =>
        unreachable
          ? Effect.andThen(Effect.sync(tried), Effect.fail(offline()))
          : Effect.acquireRelease(
              Effect.sync(() => {
                for (const envelope of log.slice(afterCursor)) Queue.offerUnsafe(queue, envelope)
                listeners.add(queue)
              }),
              () =>
                Effect.sync(() => {
                  listeners.delete(queue)
                })
            )
      )
  }
  const dropFeeds = () => {
    for (const listener of listeners) Queue.failCauseUnsafe(listener, Cause.fail(offline()))
    listeners.clear()
  }
  const all: Handlers = { ...handlers, ...options.handlers }
  for (const call of options.dropFeedsOn ?? []) {
    const handle = all[call] as (...args: never[]) => Effect.Effect<unknown, unknown>
    ;(all as Record<string, unknown>)[call] = (...args: never[]) =>
      Effect.andThen(Effect.sync(dropFeeds), handle(...args))
  }
  return {
    handlers: all,
    /** Appends a change as another client or an agent would, such as an agent's entry. */
    append,
    /** The Coordinator goes: every feed fails, and every read fails until it is back. */
    goAway: () => {
      unreachable = true
      triedWhileAway = false
      dropFeeds()
    },
    /** Settles once a feed has tried to read again since the Coordinator went. */
    triedWhileAway: () =>
      triedWhileAway
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            awaitingTry.add(resolve)
          }),
    /** The Coordinator is back: the feeds reconnect at their next try. */
    comeBack: () => {
      unreachable = false
    }
  }
}

/**
 * The real workstream client over an in-memory Coordinator, made afresh for
 * each render. Nothing disposes it: a docs page renders several stories at
 * once, and each keeps its own until the page goes.
 */
export const fakeCoordinator = (
  options: FakeCoordinatorOptions = {},
  sessions?: readonly SessionSummary[]
) => {
  const server = coordinatorStore(options, sessions)
  const runtime = ManagedRuntime.make(
    Layer.effect(
      CoordinatorClient,
      Effect.map(RpcTest.makeClient(ClientCoordinatorRpcs), (rpc): Coordinator => ({
        ...rpc,
        ...options.intercept?.(rpc)
      }))
    ).pipe(Layer.provide(ClientCoordinatorRpcs.toLayer(server.handlers)))
  )
  const connection = settable<Connection>(options.connection ?? { status: "live" })
  const holds = new Map<string, Promise<void>>()
  const wrap: WrapCollection = (config) => ({
    ...config,
    sync: {
      ...config.sync,
      sync: (params) =>
        config.sync.sync({
          ...params,
          commit(signal) {
            const hold = config.id === undefined ? undefined : holds.get(config.id)
            return hold === undefined
              ? params.commit(signal)
              : hold.then(async () => {
                  await params.commit(signal)
                })
          }
        })
    }
  })
  const client = workstreamClientFromRuntime(runtime, wrap, undefined, {
    hasSession: () => true,
    verifySession: async () => {}
  })
  client.start()
  return {
    coordinator: {
      ...client,
      target: { address: "http://127.0.0.1:7430" },
      canStart: true,
      connection: connection.store satisfies Store<Connection>,
      reconnect: async () => connection.store.getSnapshot()
    },
    append: server.append,
    /** Holds a single projection's commit while the other projections apply the change. */
    holdProjection(id: string) {
      const hold = Promise.withResolvers<void>()
      holds.set(id, hold.promise)
      return () => {
        if (holds.get(id) === hold.promise) holds.delete(id)
        hold.resolve()
      }
    },
    setConnection: connection.set,
    /**
     * The Coordinator goes away, as the real client sees it: the connection
     * retries, every feed fails and stays down, and the collections keep what
     * they last read.
     */
    loseConnection: () => {
      server.goAway()
      connection.set({ status: "retrying" })
    },
    /** Settles once a feed has retried while the Coordinator was gone. */
    retriedWhileAway: server.triedWhileAway,
    /** It comes back: connected, and the feeds catch up at their next try. */
    regainConnection: () => {
      server.comeBack()
      connection.set({ status: "live" })
    }
  }
}

export type FakeCoordinator = ReturnType<typeof fakeCoordinator>

type Call = Exclude<keyof Coordinator, symbol>

/**
 * An `intercept` whose calls reach the Coordinator, which commits them, and
 * whose first `times` replies are lost on the way back, as when the socket
 * closes: the client cannot tell whether they were saved.
 */
export const loseReplies =
  (calls: ReadonlyArray<Call>, times = 1) =>
  (rpc: Coordinator): Partial<Coordinator> => {
    let lost = 0
    return Object.fromEntries(
      calls.map((call) => [
        call,
        (input: never, options: never) =>
          Effect.flatMap(
            (rpc[call] as (input: never, options: never) => Effect.Effect<unknown, unknown>)(
              input,
              options
            ),
            (answer) =>
              lost++ < times
                ? Effect.fail(
                    new RpcClientError.RpcClientError({
                      reason: new Socket.SocketCloseError({ code: 1006 })
                    })
                  )
                : Effect.succeed(answer)
          )
      ])
    ) as Partial<Coordinator>
  }

/**
 * An `intercept` whose first `times` calls never reach the Coordinator, as
 * when the socket closes on the way out: the client cannot tell either, so
 * it keeps them for Retry, and the log does not change meanwhile.
 */
export const loseRequests =
  (calls: ReadonlyArray<Call>, times = 1) =>
  (rpc: Coordinator): Partial<Coordinator> => {
    let lost = 0
    return Object.fromEntries(
      calls.map((call) => [
        call,
        (input: never, options: never) =>
          Effect.suspend(() =>
            lost++ < times
              ? Effect.fail(
                  new RpcClientError.RpcClientError({
                    reason: new Socket.SocketCloseError({ code: 1006 })
                  })
                )
              : (rpc[call] as (input: never, options: never) => Effect.Effect<unknown, unknown>)(
                  input,
                  options
                )
          )
      ])
    ) as Partial<Coordinator>
  }

/**
 * An `intercept` whose calls reach the Coordinator, which commits them, and
 * whose replies wait until the story calls `release`, so that the engineer
 * can act while a write is answered. Each render holds afresh.
 */
export const holdReplies = (calls: ReadonlyArray<Call>) => {
  let gate = Promise.withResolvers<void>()
  return {
    intercept: (rpc: Coordinator): Partial<Coordinator> => {
      gate = Promise.withResolvers<void>()
      return Object.fromEntries(
        calls.map((call) => [
          call,
          (input: never, options: never) =>
            Effect.tap(
              (rpc[call] as (input: never, options: never) => Effect.Effect<unknown, unknown>)(
                input,
                options
              ),
              () => Effect.promise(() => gate.promise)
            )
        ])
      ) as Partial<Coordinator>
    },
    /** The held replies arrive. */
    release: () => gate.resolve()
  }
}
