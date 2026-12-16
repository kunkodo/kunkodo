import { ClientManagerRpcs } from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { Socket } from "effect/socket"
import { type ClientToken, proveAccess } from "./AccessProof.ts"
import { cannotOpen, layerWebSocketProtocolNoDeps } from "./WebSocketProtocol.ts"

export interface AgentManagerOptions<E = never> {
  /** The Agent Manager's RPC endpoint, e.g. `ws://127.0.0.1:7420/rpc`. */
  readonly url: string
  readonly token: ClientToken<E>
}

/** The Web Crypto of browsers, Electron's pages and Node alike. */
const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

/** A typed client for the client ↔ Agent Manager RPC group. */
export class AgentManagerClient extends Context.Service<
  AgentManagerClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof ClientManagerRpcs>, RpcClientError.RpcClientError>
>()("kunkodo/client/AgentManagerClient") {
  /**
   * The client on any way of making a request and a WebSocket. Tests give it
   * fake ones.
   *
   * Every connection starts with the exchange of `proveAccess`: a request for
   * a challenge, and only when the answer proves that the Agent Manager
   * listens, a WebSocket that proves the client in turn. An exchange that
   * fails counts as a connection that failed, and is tried again like one.
   *
   * The WebSocket is a connection of its own, made moments after the one that
   * the proof came over. What takes the port in between, with the Agent
   * Manager gone, is sent the calls that wait (see `proveAccess`).
   */
  static readonly layerNoDeps = <E = never>({
    url,
    token
  }: AgentManagerOptions<E>): Layer.Layer<
    AgentManagerClient,
    never,
    HttpClient.HttpClient | Socket.WebSocketConstructor
  > =>
    Layer.effect(AgentManagerClient, RpcClient.make(ClientManagerRpcs)).pipe(
      Layer.provide(
        layerWebSocketProtocolNoDeps(url, proveAccess(url, token).pipe(Effect.mapError(cannotOpen)))
      ),
      Layer.provide(CryptoLive)
    )

  /**
   * Connects to the Agent Manager, with the runtime's own `fetch` and
   * `WebSocket`. A page needs both in its `Content-Security-Policy`: for the
   * address above, `connect-src http://127.0.0.1:* ws://127.0.0.1:*`.
   */
  static readonly layer = <E = never>(
    options: AgentManagerOptions<E>
  ): Layer.Layer<AgentManagerClient> =>
    AgentManagerClient.layerNoDeps(options).pipe(
      Layer.provide([FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal])
    )
}
