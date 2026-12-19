import { ClientManagerRpcs } from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { Socket } from "effect/socket"
import { AccessUnproven, type ClientToken, proveAccess } from "./AccessProof.ts"
import { notifySafely } from "./notifySafely.ts"
import type { RetryNow } from "./RetryNow.ts"
import { cannotOpen, layerWebSocketProtocolNoDeps } from "./WebSocketProtocol.ts"

export type Connection =
  | { readonly status: "connecting" | "live" | "retrying" }
  | { readonly status: "unproven"; readonly step: AccessUnproven["step"] }

export interface AgentManagerOptions<E = never> {
  /** The Agent Manager's RPC endpoint, e.g. `ws://127.0.0.1:7420/rpc`. */
  readonly url: string
  readonly token: ClientToken<E>
  readonly onConnection?: (connection: Connection) => void
  /** Lets the host cut short the wait before the next attempt to connect. */
  readonly retryNow?: RetryNow
}

/**
 * The Agent Manager's RPC endpoint at its address: `ws://127.0.0.1:7420/rpc`
 * for `http://127.0.0.1:7420`. Hosts know the address; the client dials this.
 */
export const rpcUrl = (address: string): string => {
  const url = new URL("/rpc", address)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url.href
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
    token,
    onConnection,
    retryNow
  }: AgentManagerOptions<E>): Layer.Layer<
    AgentManagerClient,
    never,
    HttpClient.HttpClient | Socket.WebSocketConstructor
  > =>
    Layer.suspend(() => {
      let connected = false
      const report = (connection: Connection) => {
        connected = connection.status === "live"
        notifySafely(() => onConnection?.(connection))
      }
      return Layer.effect(AgentManagerClient, RpcClient.make(ClientManagerRpcs)).pipe(
        Layer.provide(
          layerWebSocketProtocolNoDeps(
            url,
            proveAccess("agent-manager", url, token).pipe(Effect.mapError(cannotOpen)),
            ({ reason }) =>
              Effect.sync(() => {
                if (
                  reason._tag === "SocketOpenError" &&
                  reason.cause instanceof AccessUnproven &&
                  !reason.cause.unreachable
                ) {
                  report({ status: "unproven", step: reason.cause.step })
                } else report({ status: "retrying" })
              }),
            retryNow?.policy
          )
        ),
        Layer.provide(
          Layer.succeed(RpcClient.ConnectionHooks, {
            onConnect: Effect.sync(() => {
              report({ status: "live" })
            }),
            // Effect runs this even for failed opens. Only the transient
            // error hook knows which step failed on those attempts.
            onDisconnect: Effect.sync(() => {
              if (connected) report({ status: "retrying" })
            })
          })
        ),
        Layer.provide(CryptoLive)
      )
    })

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
