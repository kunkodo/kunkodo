import { makeWebSocket, proveAccess } from "@kunkodo/client"
import { dataDirectory, readClientToken } from "@kunkodo/data-directory"
import {
  type FirstPrompt,
  ManagerCoordinatorRpcs,
  type SessionId,
  type SessionWorkstreamStart
} from "@kunkodo/protocol"
import { Config, Context, Effect, FileSystem, Layer, Schedule, Schema } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

type WorkstreamChoice = Exclude<NonNullable<FirstPrompt["workstream"]>, { readonly type: "none" }>

class CoordinatorConnectionError extends Schema.TaggedError<
  CoordinatorConnectionError,
  { readonly brand: unique symbol }
>()("CoordinatorConnectionError", {
  step: Schema.Literals(["token", "challenge", "listener", "unconfirmed"])
}) {}

/** The manager group on the local Workstream Coordinator. */
export class CoordinatorConnection extends Context.Service<
  CoordinatorConnection,
  {
    start(
      sessionId: SessionId,
      choice: WorkstreamChoice,
      title: string
    ): Effect.Effect<SessionWorkstreamStart>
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

      const start = Effect.fn("CoordinatorConnection.start")(
        function* (sessionId: SessionId, choice: WorkstreamChoice, title: string) {
          // Dial on demand. Each call reconnects and reads the token again, so
          // a missing token or an old connection cannot block startup.
          const protocols = yield* prove
          const socket = yield* makeWebSocket(url, Effect.succeed(protocols))
          const protocol = yield* RpcClient.makeProtocolSocket({
            // A lost reply can follow a committed write. Report that outcome
            // rather than retrying it or reusing the single-use proof.
            retryPolicy: Schedule.recurs(0)
          }).pipe(Effect.provideService(Socket.Socket, socket))
          const client = yield* RpcClient.make(ManagerCoordinatorRpcs).pipe(
            Effect.provideService(RpcClient.Protocol, protocol)
          )
          // This key belongs to the creation-time write, in the session's
          // scope. It is independent of any later user or agent writes.
          const key = { sessionId, idempotencyKey: "session-start" }
          const write =
            choice.type === "existing"
              ? client.AttachStartedSession({ ...key, workstreamId: choice.workstreamId })
              : client.CreateSessionWorkstream({
                  ...key,
                  title: choice.title ?? title,
                  ...(choice.brief === undefined ? {} : { brief: choice.brief }),
                  ...(choice.links === undefined ? {} : { links: choice.links })
                })
          const { workstream, cursor } = yield* write.pipe(
            Effect.timeoutOrElse({
              duration: "3 seconds",
              orElse: () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))
            })
          )
          return { type: "attached", workstreamId: workstream.id, cursor } as const
        },
        Effect.scoped,
        Effect.catchTags({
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
      // Capture the platform layers for the scoped connections.
      const context = yield* Effect.context<Effect.Services<ReturnType<typeof start>>>()
      return CoordinatorConnection.of({
        start: (...args) => Effect.provide(start(...args), context)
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
