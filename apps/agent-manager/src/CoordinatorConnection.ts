import { makeWebSocket, proveAccess } from "@kunkodo/client"
import { dataDirectory, readClientToken } from "@kunkodo/data-directory"
import {
  type EventEnvelope,
  type FirstPrompt,
  type ManagerId,
  type StoreError,
  ManagerCoordinatorRpcs,
  type SessionId,
  type SessionWorkstreamStart
} from "@kunkodo/protocol"
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Predicate,
  Schedule,
  Schema,
  type Scope,
  Stream
} from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

const isRpcClientError = (error: unknown): error is RpcClientError.RpcClientError =>
  Predicate.isTagged(error, "RpcClientError")

type WorkstreamChoice = Exclude<NonNullable<FirstPrompt["workstream"]>, { readonly type: "none" }>

/**
 * The Coordinator could not be asked, or did not answer: its token could not
 * be read (`token`), it did not prove that it has it in time (`challenge`),
 * nothing listens on its port (`listener`), or the call was sent and no answer
 * came (`unconfirmed`), so a write may or may not have been made.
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

/** The manager group on the local Workstream Coordinator. */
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
    /** Holds one connection for the stream. Its reader owns reconnection. */
    events(
      afterCursor: number,
      connected: (client: ManagerClient) => Effect.Effect<void, StoreError>,
      managerId?: ManagerId
    ): Stream.Stream<
      EventEnvelope,
      CoordinatorConnectionError | RpcClientError.RpcClientError | StoreError
    >
    /**
     * Connects, runs `use` with the client, and disconnects. Every call dials
     * again and reads the token again, as `start` does. Access has 3 seconds
     * and `use` 10, so it never takes long, whatever the Coordinator does: an
     * agent's tool call waits on it (workstream-coordinator-core 0018). A
     * lost connection or answer fails with `CoordinatorConnectionError`, and
     * nothing is sent again.
     */
    manager<A, E>(
      use: (client: ManagerClient) => Effect.Effect<A, E | RpcClientError.RpcClientError>
    ): Effect.Effect<A, Exclude<E, RpcClientError.RpcClientError> | CoordinatorConnectionError>
  }
>()("kunkodo/agent-manager/CoordinatorConnection") {
  static readonly layer = Layer.effect(
    CoordinatorConnection,
    Effect.gen(function* () {
      const directory = yield* dataDirectory("workstream-coordinator")
      const fs = yield* FileSystem.FileSystem
      const port = yield* Config.Port("KUNKODO_COORDINATOR_PORT").pipe(Config.withDefault(7430))
      const url = `ws://127.0.0.1:${port}/rpc/manager`
      const token = readClientToken(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fs)
      )
      const prove = proveAccess("workstream-coordinator", url, token).pipe(
        Effect.mapError(({ step }) => new CoordinatorConnectionError({ step })),
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.fail(new CoordinatorConnectionError({ step: "challenge" }))
        })
      )

      // Dial on demand. Each call reconnects and reads the token again, so
      // a missing token or an old connection cannot block startup.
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
              orElse: () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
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
        use: (client: ManagerClient) => Effect.Effect<A, E | RpcClientError.RpcClientError>
      ) =>
        dial.pipe(
          Effect.flatMap((client) =>
            use(client).pipe(
              Effect.timeoutOrElse({
                duration: managerCallTime,
                orElse: () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
              })
            )
          ),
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
        manager: (use) => Effect.provide(manager(use), context),
        events: (afterCursor, connected, managerId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const client = yield* dial
              yield* client.Health().pipe(
                Effect.timeoutOrElse({
                  duration: managerCallTime,
                  orElse: () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
                })
              )
              yield* connected(client)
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
