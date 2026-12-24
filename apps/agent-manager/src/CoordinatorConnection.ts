import { makeWebSocket, proveAccess, rpcUrl } from "@kunkodo/client"
import {
  type EventEnvelope,
  type FirstPrompt,
  type ManagerId,
  type MemberId,
  type StoreError,
  ManagerCoordinatorRpcs,
  type SessionId,
  type SessionWorkstreamStart
} from "@kunkodo/protocol"
import { Context, Effect, Layer, Predicate, Schedule, Schema, type Scope, Stream } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { coordinatorAccess } from "./CoordinatorAccess.ts"

const isRpcClientError = (error: unknown): error is RpcClientError.RpcClientError =>
  Predicate.isTagged(error, "RpcClientError")

type WorkstreamChoice = Exclude<NonNullable<FirstPrompt["workstream"]>, { readonly type: "none" }>

/**
 * The Coordinator could not be asked, or did not answer: its token or this
 * machine's credential could not be read (`token`), it did not prove that it
 * has it in time (`challenge`), nothing listens at its address (`listener`),
 * or the call was sent and no answer came (`unconfirmed`), so a write may or
 * may not have been made.
 */
export class CoordinatorConnectionError extends Schema.TaggedError<
  CoordinatorConnectionError,
  { readonly brand: unique symbol }
>()("CoordinatorConnectionError", {
  step: Schema.Literals(["token", "challenge", "listener", "unconfirmed"])
}) {}

/** The manager group's client, as `manager` hands it over. */
export type ManagerClient = RpcClient.FromGroup<
  typeof ManagerCoordinatorRpcs,
  RpcClientError.RpcClientError
>

/** How long one use of the manager group may take, once access is proved. */
const managerCallTime = "10 seconds"

/**
 * The change log of the Coordinator that answers, by which what is kept of its
 * cursors goes (team-coordinator 0004).
 */
export interface CoordinatorLog {
  /** Its identity, or an empty text for a Coordinator from before they had one. */
  readonly id: string
  /** Where it ends, which the same Coordinators do not say. */
  readonly headCursor: number | undefined
  /** Whose machine this is there, which they do not say either. */
  readonly memberId?: MemberId | undefined
}

const unconfirmed = () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))

/** The log of the Coordinator at the other end of this connection. */
export const coordinatorLogOf = Effect.fn("coordinatorLogOf")(function* (client: ManagerClient) {
  const { changeLogId, headCursor, memberId } = yield* client
    .Health()
    .pipe(Effect.timeoutOrElse({ duration: managerCallTime, orElse: unconfirmed }))
  // It could not read its log's end now, or whose machine this is: whether a
  // cursor is past it, or a comment is that member's own, would stay unknown
  // for as long as the connection holds.
  if (changeLogId !== undefined && headCursor === undefined) return yield* unconfirmed()
  return { id: changeLogId ?? "", headCursor, memberId } satisfies CoordinatorLog
})

/**
 * The time by the Coordinator's clock, for what is compared with the times of
 * its events: never this machine's, which can differ (team-coordinator 0004).
 */
export const coordinatorTime = Effect.fn("coordinatorTime")(function* (
  coordinator: typeof CoordinatorConnection.Service
) {
  const { time } = yield* coordinator.manager((client) => client.Health())
  return time ?? (yield* unconfirmed())
})

/** The manager group on the Workstream Coordinator that this machine uses. */
export class CoordinatorConnection extends Context.Service<
  CoordinatorConnection,
  {
    /**
     * Puts a session that is starting in a workstream, as its creator chose.
     * A checker declares its role as it is attached (decision-review 0009).
     */
    start(
      sessionId: SessionId,
      choice: WorkstreamChoice,
      title: string,
      role?: "checker"
    ): Effect.Effect<SessionWorkstreamStart>
    /**
     * Holds one connection for the stream. Its reader owns reconnection, and
     * says once connected after which cursor to begin, in the log that this
     * connection reads.
     */
    events(
      from: (log: CoordinatorLog, client: ManagerClient) => Effect.Effect<number, StoreError>,
      managerId?: ManagerId
    ): Stream.Stream<
      EventEnvelope,
      CoordinatorConnectionError | RpcClientError.RpcClientError | StoreError
    >
    /**
     * Connects, runs `use` with the client, and disconnects. Every call dials
     * again and reads the token or the credential again, as `start` does.
     * Access has 3 seconds and `use` 10, so it never takes long, whatever the
     * Coordinator does: an agent's tool call waits on it
     * (workstream-coordinator-core 0018). A lost connection or answer fails
     * with `CoordinatorConnectionError`, and nothing is sent again. A
     * long-lived reader supplies individual call bounds and owns recovery.
     */
    manager<A, E>(
      use: (client: ManagerClient) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
      options?: { readonly longLived: true }
    ): Effect.Effect<A, Exclude<E, RpcClientError.RpcClientError> | CoordinatorConnectionError>
  }
>()("kunkodo/agent-manager/CoordinatorConnection") {
  static readonly layer = Layer.effect(
    CoordinatorConnection,
    Effect.gen(function* () {
      const { address, secret } = yield* coordinatorAccess
      const url = rpcUrl(address, "/rpc/manager")
      const prove = proveAccess(
        "workstream-coordinator",
        url,
        // The client says only that it could not be had. No message quotes it.
        Effect.tapError(secret, ({ message }) => Effect.logDebug(message))
      ).pipe(
        Effect.mapError(({ step }) => new CoordinatorConnectionError({ step })),
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.fail(new CoordinatorConnectionError({ step: "challenge" }))
        })
      )

      // Dial on demand. Each call reconnects and reads the token or the
      // credential again, so a missing one or an old connection cannot block
      // startup.
      const dial = Effect.gen(function* () {
        const protocols = yield* prove
        const socket = yield* makeWebSocket(url, Effect.succeed(protocols))
        const protocol = yield* RpcClient.makeProtocolSocket({
          // A lost reply can follow a committed write. Report that outcome
          // rather than retrying it or reusing the single-use proof.
          retryPolicy: Schedule.recurs(0)
        }).pipe(Effect.provideService(Socket.Socket, socket))
        return yield* RpcClient.make(ManagerCoordinatorRpcs).pipe(
          Effect.provideService(RpcClient.Protocol, protocol)
        )
      })

      const start = Effect.fn("CoordinatorConnection.start")(
        function* (
          sessionId: SessionId,
          choice: WorkstreamChoice,
          title: string,
          role?: "checker"
        ) {
          const client = yield* dial
          // This key belongs to the creation-time write, in the session's
          // scope. It is independent of any later user or agent writes.
          const key = { sessionId, idempotencyKey: "session-start" }
          const { workstream, cursor } = yield* Effect.gen(function* () {
            if (choice.type === "existing") {
              return yield* client.AttachStartedSession({
                ...key,
                workstreamId: choice.workstreamId,
                ...(role === undefined ? {} : { role })
              })
            }
            return yield* client.CreateSessionWorkstream({
              ...key,
              title: choice.title ?? title,
              ...(choice.brief === undefined ? {} : { brief: choice.brief }),
              ...(choice.links === undefined ? {} : { links: choice.links })
            })
          }).pipe(
            Effect.timeoutOrElse({
              duration: "3 seconds",
              orElse: unconfirmed
            })
          )
          return { type: "attached", workstreamId: workstream.id, cursor } as const
        },
        Effect.scoped,
        Effect.catchTags({
          CheckerWriteForbidden: () =>
            Effect.succeed({ type: "failed", reason: "coordinator_rejected" } as const),
          CoordinatorConnectionError: ({ step }) =>
            Effect.succeed({ type: "failed", reason: step } as const),
          WorkstreamNotFound: () =>
            Effect.succeed({ type: "failed", reason: "workstream_not_found" } as const),
          SessionAlreadyAttached: () =>
            Effect.succeed({ type: "failed", reason: "session_already_attached" } as const),
          SessionNotOnMachine: () =>
            Effect.succeed({ type: "failed", reason: "coordinator_rejected" } as const),
          StoreError: () =>
            Effect.succeed({ type: "failed", reason: "coordinator_rejected" } as const),
          IdempotencyKeyReused: () =>
            Effect.succeed({ type: "failed", reason: "coordinator_rejected" } as const),
          RpcClientError: ({ reason }) =>
            Effect.succeed({
              type: "failed",
              reason: reason._tag === "SocketOpenError" ? "listener" : "unconfirmed"
            } as const)
        }),
        Effect.catchDefect((defect) =>
          Effect.logError("The Coordinator attachment attempt ended unexpectedly", defect).pipe(
            Effect.as({ type: "failed", reason: "unconfirmed" } as const)
          )
        )
      )
      const manager = <A, E>(
        use: (client: ManagerClient) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
        options?: { readonly longLived: true }
      ) =>
        dial.pipe(
          Effect.flatMap((client) => {
            const call = use(client)
            return options?.longLived
              ? call
              : call.pipe(Effect.timeoutOrElse({ duration: managerCallTime, orElse: unconfirmed }))
          }),
          Effect.scoped,
          Effect.mapError((error) =>
            isRpcClientError(error)
              ? new CoordinatorConnectionError({
                  step: error.reason._tag === "SocketOpenError" ? "listener" : "unconfirmed"
                })
              : error
          ),
          Effect.withSpan("CoordinatorConnection.manager")
          // What `mapError` took out, the type still names.
        ) as Effect.Effect<
          A,
          Exclude<E, RpcClientError.RpcClientError> | CoordinatorConnectionError,
          Exclude<Effect.Services<typeof dial>, Scope.Scope>
        >

      // Capture the platform layers for the scoped connections.
      const context = yield* Effect.context<Effect.Services<ReturnType<typeof start>>>()
      return CoordinatorConnection.of({
        start: (...args) => Effect.provide(start(...args), context),
        manager: (use, options) => Effect.provide(manager(use, options), context),
        events: (from, managerId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const client = yield* dial
              const afterCursor = yield* from(yield* coordinatorLogOf(client), client)
              return client.Events({
                afterCursor,
                ...(managerId === undefined ? {} : { managerId })
              })
            }).pipe(Effect.provide(context))
          )
      })
    })
  ).pipe(
    Layer.provide([
      FetchHttpClient.layer,
      Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)),
      RpcSerialization.layerJson,
      Socket.layerWebSocketConstructorGlobal
    ])
  )
}
