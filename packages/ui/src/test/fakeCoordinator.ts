// A Workstream Coordinator that is not there, for tests and stories only: the
// real client (`workstreamClientFromRuntime`, with its pending actions and
// confirmation by the feed) over an in-memory change log that answers the
// client RPC group as the Coordinator does.
import {
  type Connection,
  type DecisionEventManager,
  CoordinatorClient,
  type Store,
  workstreamClientFromRuntime
} from "@kunkodo/client"
import {
  type Attachment,
  type Change,
  type ChangeEnvelope,
  ClientCoordinatorRpcs,
  type Entry,
  EntryId,
  IdempotencyKeyReused,
  ReviewConflict,
  SessionNotAttached,
  StoreError,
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
  readonly workstreams?: ReadonlyArray<Workstream>
  /** In log order. */
  readonly entries?: ReadonlyArray<Entry>
  readonly attachments?: ReadonlyArray<Attachment>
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

/** An in-memory Coordinator's change log, and the client RPC group's answers from it. */
export const coordinatorStore = (options: FakeCoordinatorOptions = {}) => {
  const log: ChangeEnvelope[] = []
  const listeners = new Set<Queue.Enqueue<ChangeEnvelope, StoreError>>()
  const workstreams = new Map<string, Workstream>()
  const attachments = new Map<string, Attachment>()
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
    for (const listener of listeners) Queue.offerUnsafe(listener, envelope)
    return cursor
  }
  for (const row of options.workstreams ?? []) append({ type: "workstream", workstream: row })
  for (const entry of options.entries ?? []) append({ type: "entry", entry })
  for (const attachment of options.attachments ?? [])
    append({ type: "session_attached", attachment })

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
    Health: () => Effect.die("Not faked"),
    Shutdown: () => Effect.die("Not faked"),
    Subscribe: () => Effect.die("Not faked"),
    Unsubscribe: () => Effect.die("Not faked"),
    DismissEvent: () => Effect.die("Not faked"),
    SetForgeToken: () => Effect.die("Not faked"),
    RemoveForgeToken: () => Effect.die("Not faked"),
    ListIntegrations: () => Effect.die("Not faked"),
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
    WriteEntry: ({ idempotencyKey, workstreamId: id, entry: body, seenThrough }) =>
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
          return Effect.succeed({ entry, cursor: append({ type: "entry", entry }) })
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
  manager?: DecisionEventManager
) => {
  const server = coordinatorStore(options)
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
  const client = workstreamClientFromRuntime(runtime, undefined, undefined, manager)
  client.start()
  return {
    coordinator: {
      ...client,
      connection: connection.store satisfies Store<Connection>,
      reconnect: async () => connection.store.getSnapshot()
    },
    append: server.append,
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
