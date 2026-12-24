import {
  type AgentEvent,
  type DeliveryOutcome,
  type EventEnvelope,
  type SessionClosed,
  type SessionId,
  type SessionIsChecker,
  type SessionNotFound,
  type StoreError,
  subscriberSession
} from "@kunkodo/protocol"
import { Duration, Effect, FiberMap, Schedule, Semaphore, Stream } from "effect"
import {
  CoordinatorConnection,
  CoordinatorConnectionError,
  type CoordinatorLog,
  coordinatorLogOf,
  type ManagerClient
} from "./CoordinatorConnection.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { SessionStore } from "./SessionStore.ts"
import { WorkflowSignals } from "./WorkflowSignals.ts"

const firstDelay = 1000
const maxDelay = 30_000
const closureRetry = Schedule.exponential(firstDelay).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.millis(maxDelay)))
  )
)

const unconfirmed = () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))

/** Starts the one event reader for the manager and hands back its close notification. */
export const startCoordinatorEvents = Effect.fn("CoordinatorEvents.start")(function* (
  sendEvent: (
    sessionId: SessionId,
    event: Exclude<AgentEvent, { type: "unknown" }>,
    key: string
  ) => Effect.Effect<unknown, SessionClosed | SessionNotFound | SessionIsChecker | StoreError>
) {
  const coordinator = yield* CoordinatorConnection
  const store = yield* CoordinatorEventStore
  const sessions = yield* SessionStore
  const signals = yield* WorkflowSignals
  const closures = yield* FiberMap.make<SessionId>()
  const closureCalls = yield* Semaphore.make(4)

  // Which Coordinator answers is known only once connected: the closure is
  // confirmed to the log that it was written to.
  const report = Effect.fnUntraced(function* (
    sessionId: SessionId,
    client: ManagerClient,
    log: CoordinatorLog
  ) {
    if (!(yield* store.closurePending(log.id, sessionId))) return
    yield* client.EndSessionSubscriptions({ sessionId, idempotencyKey: "session-closed" }).pipe(
      Effect.asVoid,
      // It is another machine's there, as after this one was enrolled anew:
      // no subscription of it is this one's to end, now or later.
      Effect.catchTag("SessionNotOnMachine", () =>
        Effect.logWarning(
          `The Coordinator has session ${sessionId} on another machine, so its closure is not reported.`
        )
      )
    )
    yield* store.markClosureReported(log.id, sessionId)
  })
  // An older Coordinator can reject this RPC as a defect until upgraded.
  const confirming = <E, R>(reporting: Effect.Effect<void, E, R>) =>
    reporting.pipe(Effect.catchDefect(unconfirmed), closureCalls.withPermits(1))

  const recordClosure = Effect.fn("CoordinatorEvents.recordClosure")(function* (
    sessionId: SessionId,
    connected?: { readonly client: ManagerClient; readonly log: CoordinatorLog }
  ) {
    const retry = coordinator
      .manager((client) =>
        Effect.flatMap(coordinatorLogOf(client), (log) => report(sessionId, client, log))
      )
      .pipe(confirming, Effect.retry(closureRetry))
    const reconcile =
      connected === undefined
        ? retry
        : report(sessionId, connected.client, connected.log).pipe(
            Effect.timeoutOrElse({ duration: "10 seconds", orElse: unconfirmed }),
            confirming,
            Effect.catch(() => retry)
          )
    yield* FiberMap.run(closures, sessionId, { onlyIfMissing: true })(reconcile)
  })

  let delay = firstDelay
  let failuresSinceConnect = 0
  // The log that the open stream reads, and where the reader is in it.
  let log: CoordinatorLog = { id: "", headCursor: undefined }
  let position = 0
  const connected = Effect.fnUntraced(function* (current: CoordinatorLog, client: ManagerClient) {
    delay = firstDelay
    failuresSinceConnect = 0
    log = current
    // It can be another Coordinator, or one that lost what it was told.
    yield* signals.accounts.open
    // First: a log that went back has its closures reported again too.
    position = yield* store.resume("sessions", log)
    for (const sessionId of yield* store.pendingClosures(log.id))
      yield* recordClosure(sessionId, { client, log })
    return position
  })
  const advance = Effect.fnUntraced(function* (cursor: number) {
    yield* store.advance("sessions", log.id, position, cursor)
    position = cursor
  })

  let failedCursor: number | undefined
  const deliver = Effect.fn("CoordinatorEvents.deliver")(function* ({
    cursor,
    record
  }: EventEnvelope) {
    const { subscriber, event, id } = record
    const sessionId = subscriberSession(subscriber)
    // The separate workflow reader supplies a manager id and handles its events.
    if (sessionId === undefined) {
      yield* Effect.logWarning(
        `Coordinator event ${id} at cursor ${cursor} is not for a session. It remains pending.`
      )
      return yield* advance(cursor)
    }
    const accept = Effect.gen(function* () {
      if (event.type === "unknown") return
      return yield* sendEvent(sessionId, event, `coordinator-event:${id}`).pipe(
        Effect.as({ type: "delivered" } as const),
        Effect.catchTags({
          SessionClosed: (error) =>
            Effect.gen(function* () {
              // The actor can refuse a prompt while a close is still in flight.
              if (!(yield* sessions.isClosed(sessionId))) return yield* error
              return { type: "undelivered", reason: "session_closed" } as const
            }),
          SessionNotFound: () => Effect.undefined,
          SessionIsChecker: () => Effect.undefined
        })
      )
    }).pipe(
      Effect.catchTag("StoreError", (error) =>
        Effect.gen(function* () {
          if (yield* sessions.readable(sessionId)) return yield* error
          yield* Effect.logWarning(
            `Session ${sessionId} could not be read for Coordinator event ${id}.`
          )
          return undefined
        })
      )
    )
    yield* Effect.gen(function* () {
      const outcome: DeliveryOutcome | undefined = yield* accept
      if (outcome !== undefined) {
        yield* coordinator
          .manager((client) =>
            client.ReportEventDelivery({
              sessionId,
              eventId: id,
              outcome,
              idempotencyKey: `event-delivery:${id}`
            })
          )
          .pipe(
            // A terminal outcome may already have been recorded since the stream read the event.
            Effect.catchTag("EventDeliveryConflict", () => Effect.void)
          )
      }
      // For an event we cannot route or read, its durable outcome is still pending.
      yield* advance(cursor)
      failedCursor = undefined
    }).pipe(
      Effect.tapError((error) => {
        const warn = error._tag === "StoreError" || failedCursor === cursor
        failedCursor = cursor
        return warn
          ? Effect.logWarning(
              `Could not finish Coordinator event ${id} at cursor ${cursor}`,
              error._tag
            )
          : Effect.void
      })
    )
  })

  const consume = Effect.gen(function* () {
    yield* coordinator.events(connected).pipe(Stream.runForEach(deliver))
  }).pipe(
    Effect.catch((error) => {
      failuresSinceConnect++
      return error._tag === "StoreError" || failuresSinceConnect > 1
        ? Effect.logWarning("The Coordinator event stream ended", error._tag)
        : Effect.logDebug("The Coordinator event stream ended", error._tag)
    }),
    Effect.catchDefect(() =>
      Effect.logWarning("The Coordinator event connection ended unexpectedly")
    )
  )
  yield* Effect.gen(function* () {
    const { sessions: rewound } = store.rewound
    while (true) {
      yield* rewound.close
      // The other reader found that the log went back: from its start, and with
      // its closures reported again, on a connection made now.
      const moved = yield* Effect.raceFirst(
        Effect.as(consume, false),
        Effect.as(rewound.await, true)
      )
      if (moved) continue
      yield* Effect.sleep(delay)
      delay = Math.min(delay * 2, maxDelay)
    }
  }).pipe(Effect.forkScoped)
  return recordClosure
})
