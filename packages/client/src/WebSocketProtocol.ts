import { Layer } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

/**
 * The RPC transport every Kunkodo client uses (decision 0021): one
 * WebSocket per service, JSON serialization, and reconnection with backoff
 * when the socket drops.
 *
 * It uses the runtime's global `WebSocket`, which browsers, Electron's
 * renderer and Node 22+ all have, so this package has no Node dependency.
 *
 * Reconnecting does not resume in-flight streams: Effect's client fails
 * them. A cursor feed (decision 0021) must be resumed by its caller, with
 * the last cursor it saw.
 */
export const layerWebSocketProtocol = (url: string): Layer.Layer<RpcClient.Protocol> =>
  RpcClient.layerProtocolSocket({ retryTransientErrors: true }).pipe(
    Layer.provide(Socket.layerWebSocket(url)),
    Layer.provide([Socket.layerWebSocketConstructorGlobal, RpcSerialization.layerJson])
  )
