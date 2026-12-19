import { Effect, Layer, type Schedule } from "effect"
import { RpcClient, type RpcClientError, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

/**
 * What a connection offers as its subprotocols, asked again for each
 * connection. When it fails, the connection fails with what it failed with.
 */
export type Subprotocols<R = never> = Effect.Effect<ReadonlyArray<string>, Socket.SocketError, R>

/** A connection that did not come to be, for the reason given. */
export const cannotOpen = (cause: unknown) =>
  new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: "Unknown", cause }) })

/**
 * A WebSocket that offers the subprotocols it is given, which is how a client
 * proves itself (`AgentManagerClient`). Each connection asks for them again,
 * so the one after a refusal offers what there is to offer by then.
 *
 * Failing to get them counts as failing to connect, and is tried again like
 * that. A WebSocket that cannot even be made does too, and without its cause:
 * the runtime's error quotes the subprotocols.
 *
 * Getting them can take a while, and can be interrupted, as when the client
 * goes away meanwhile: no WebSocket is made then. Only the making of the
 * WebSocket, with the promise to close it, cannot.
 */
export const makeWebSocket = <R = never>(url: string, subprotocols?: Subprotocols<R>) =>
  Effect.gen(function* () {
    const construct = yield* Socket.WebSocketConstructor
    const offered =
      subprotocols === undefined
        ? Effect.undefined
        : Effect.map(subprotocols, (names) => [...names])
    return yield* Socket.fromWebSocket(
      Effect.flatMap(offered, (names) =>
        Effect.acquireRelease(
          Effect.try({
            try: () => construct(url, names),
            catch: () => cannotOpen(new Error("The WebSocket could not be made"))
          }),
          (webSocket) => Effect.sync(() => webSocket.close(1000))
        )
      )
    )
  })

/** The transport, on any way of making a WebSocket. Tests give it a fake one. */
export const layerWebSocketProtocolNoDeps = <R = never>(
  url: string,
  subprotocols?: Subprotocols<R>,
  onTransientError?: (error: RpcClientError.RpcClientError) => Effect.Effect<void>,
  /** When to try again; Effect's own backoff when not given. */
  retryPolicy?: Schedule.Schedule<unknown, Socket.SocketError>
): Layer.Layer<RpcClient.Protocol, never, Socket.WebSocketConstructor | R> =>
  RpcClient.layerProtocolSocket({
    retryTransientErrors: true,
    onTransientError,
    ...(retryPolicy === undefined ? {} : { retryPolicy })
  }).pipe(
    Layer.provide(Layer.effect(Socket.Socket, makeWebSocket(url, subprotocols))),
    Layer.provide(RpcSerialization.layerJson)
  )

/**
 * The RPC transport every Kunkodo client uses (decision 0021): one
 * WebSocket per service, JSON serialization, and reconnection with backoff
 * when the socket drops or cannot be opened.
 *
 * It uses the runtime's global `WebSocket`, which browsers, Electron's
 * renderer and Node 22+ all have, so this package has no Node dependency.
 * That one cannot set a header, which is why a proof travels as a subprotocol.
 *
 * Reconnecting does not resume in-flight streams: Effect's client fails
 * them. A cursor feed (decision 0021) must be resumed by its caller, with
 * the last cursor it saw.
 *
 * A connection that the server refuses looks like a server that is not there:
 * the runtime says no more than that it did not open. Either way the client
 * keeps trying. Until its first connection, calls wait. Once a connection has
 * broken, they fail at once, until there is another.
 */
export const layerWebSocketProtocol = <R = never>(
  url: string,
  subprotocols?: Subprotocols<R>
): Layer.Layer<RpcClient.Protocol, never, R> =>
  layerWebSocketProtocolNoDeps(url, subprotocols).pipe(
    Layer.provide(Socket.layerWebSocketConstructorGlobal)
  )
