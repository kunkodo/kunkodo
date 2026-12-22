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
  type ManagerClient
} from "./CoordinatorConnection.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { SessionStore } from "./SessionStore.ts"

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
  const closures = yield* FiberMap.make<SessionId>()
  const closureCalls = yield* Semaphore.make(4)

  const recordClosure = Effect.fn("CoordinatorEvents.recordClosure")(function* (
    sessionId: SessionId,
    connected?: ManagerClient
  ) {
    const end = (client: ManagerClient) =>
      client.EndSessionSubscriptions({ sessionId, idempotencyKey: "session-closed" })
    // An older Coordinator can reject this RPC as a defect until upgraded.
    const confirm = Effect.fnUntraced(function* (report: Effect.Effect<unknown, unknown>) {
      if (!(yield* store.closurePending(sessionId))) return
      yield* report.pipe(Effect.catchDefect(unconfirmed))
      yield* store.markClosureReported(sessionId)
    })
    const retry = confirm(coordinator.manager(end)).pipe(
      closureCalls.withPermits(1),
      Effect.retry(closureRetry)
    )
    const reconcile =
      connected === undefined
        ? retry
        : confirm(
            end(connected).pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: unconfirmed
              })
            )
          ).pipe(
            closureCalls.withPermits(1),
            Effect.catch(() => retry)
          )
    yield* FiberMap.run(closures, sessionId, { onlyIfMissing: true })(reconcile)
  })

  let delay = firstDelay
  let failuresSinceConnect = 0
  const connected = Effect.fnUntraced(function* (client: ManagerClient) {
    delay = firstDelay
    failuresSinceConnect = 0
    for (const sessionId of yield* store.pendingClosures) yield* recordClosure(sessionId, client)
  })

  let failedCursor: number | undefined
  const deliver = Effect.fn("CoordinatorEvents.deliver")(function* ({
    cursor,
    record
  }: EventEnvelope) {
    const { subscriber, event, id } = record
    const sessionId = subscriberSession(subscriber)
    // An enabled workflow's event is not asked for (`CoordinatorConnection.events`
    // names no manager), as nothing here runs a workflow yet. Should one come
    // all the same, no session is told and nothing is reported: it stays
    // pending in the Coordinator, as an event for an unknown session does.
    if (sessionId === undefined) {
      yield* Effect.logWarning(
        `Coordinator event ${id} at cursor ${cursor} is not for a session. It remains pending.`
      )
      return yield* store.advance(cursor)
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
      Effect.catchTag("StoreError", () =>
        Effect.logWarning(
          `Could not accept Coordinator event ${id} at cursor ${cursor}. It remains pending.`
        ).pipe(Effect.as(undefined))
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
      // For an event we cannot route, read or accept, its durable outcome is still pending.
      yield* store.advance(cursor)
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
    const afterCursor = yield* store.cursor
    yield* coordinator.events(afterCursor, connected).pipe(Stream.runForEach(deliver))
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
    while (true) {
      yield* consume
      yield* Effect.sleep(delay)
      delay = Math.min(delay * 2, maxDelay)
    }
  }).pipe(Effect.forkScoped)
  return recordClosure
})
