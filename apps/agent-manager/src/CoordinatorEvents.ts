import {
  type AgentEvent,
  type DeliveryOutcome,
  type EventEnvelope,
  type SessionClosed,
  type SessionId,
  type SessionIsChecker,
  type SessionNotFound,
  StoreError
} from "@kunkodo/protocol"
import { Duration, Effect, FiberMap, Schedule, Semaphore, Stream } from "effect"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { CoordinatorEventStore } from "./CoordinatorEventStore.ts"
import { SessionStore } from "./SessionStore.ts"

const reconnect = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30)))
  )
)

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
    sessionId: SessionId
  ) {
    const end = coordinator.manager((client) =>
      client.EndSessionSubscriptions({ sessionId, idempotencyKey: "session-closed" })
    )
    yield* FiberMap.run(closures, sessionId, { onlyIfMissing: true })(
      end.pipe(
        // An older Coordinator can reject this RPC as a defect until upgraded.
        Effect.catchDefect(() =>
          Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
        ),
        closureCalls.withPermits(1),
        Effect.retry(reconnect),
        Effect.asVoid
      )
    )
  })

  const reconcile = Effect.gen(function* () {
    for (const session of yield* store.closedSessions) yield* recordClosure(session)
  })

  const deliver = Effect.fn("CoordinatorEvents.deliver")(function* ({
    cursor,
    record
  }: EventEnvelope) {
    const { sessionId, event, id } = record
    const outcome: DeliveryOutcome | undefined =
      event.type === "unknown"
        ? undefined
        : yield* sendEvent(sessionId, event, `coordinator-event:${id}`).pipe(
            Effect.as({ type: "delivered" } as const),
            Effect.catchTags({
              SessionClosed: () =>
                Effect.gen(function* () {
                  // The actor can refuse a prompt while a close is still in flight.
                  if (!(yield* sessions.isClosed(sessionId))) {
                    return yield* new StoreError({ message: "The session is still closing" })
                  }
                  return { type: "undelivered", reason: "session_closed" } as const
                }),
              SessionNotFound: () => Effect.undefined,
              SessionIsChecker: () => Effect.undefined
            })
          )
    if (outcome !== undefined) {
      yield* (
        coordinator
          .manager((client) =>
            client.ReportEventDelivery({
              sessionId,
              eventId: id,
              outcome,
              idempotencyKey: `event-delivery:${id}`
            })
          )
          // A terminal outcome may already have been recorded since the stream read the event.
          .pipe(Effect.catchTag("EventDeliveryConflict", () => Effect.void))
      )
    }
    // For an event we cannot route or read, its durable outcome is still pending.
    yield* store.advance(cursor)
  })

  const consume = Effect.gen(function* () {
    const afterCursor = yield* store.cursor
    yield* coordinator.events(afterCursor, reconcile).pipe(Stream.runForEach(deliver))
  })
  yield* consume.pipe(
    Effect.catch((error) => Effect.logDebug("The Coordinator event stream ended", error._tag)),
    Effect.catchDefect(() =>
      Effect.logWarning("The Coordinator event connection ended unexpectedly")
    ),
    Effect.repeat(reconnect),
    Effect.forkScoped
  )
  return recordClosure
})
