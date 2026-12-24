import { ClientManagerRpcs } from "@kunkodo/protocol"
import { Context, Effect, Layer, Schedule } from "effect"
import { Mac, SecureRandom } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { Socket } from "effect/socket"
import { AccessUnproven, type ClientToken, proveAccess } from "./AccessProof.ts"
import { notifySafely } from "./notifySafely.ts"
import { RetryNow } from "./RetryNow.ts"
import { cannotOpen, layerWebSocketProtocolNoDeps } from "./WebSocketProtocol.ts"

export type Connection =
  | { readonly status: "connecting" | "live" | "retrying" | "revoked" }
  | { readonly status: "unproven"; readonly step: AccessUnproven["step"] }

export interface LocalClientOptions<E = never> {
  /** The service's WebSocket RPC endpoint. */
  readonly url: string
  readonly token: ClientToken<E>
  readonly onConnection?: (connection: Connection) => void
  /** Lets the host cut short the wait before the next attempt to connect. */
  readonly retryNow?: RetryNow
}

export type AgentManagerOptions<E = never> = LocalClientOptions<E>

/**
 * The Agent Manager's RPC endpoint at its address: `ws://127.0.0.1:7420/rpc`
 * for `http://127.0.0.1:7420`. Hosts know the address; the client dials this.
 */
export const rpcUrl = (address: string, path = "/rpc"): string => {
  const url = new URL(path, address)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  return url.href
}

/** The Web Crypto of browsers, Electron's pages and Node alike. */
const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

/** Shared transport for a local service with its own proof label and token. */
export const authenticatedClient = <A, E>(
  service: Parameters<typeof proveAccess>[0],
  client: Layer.Layer<A, never, RpcClient.Protocol | RpcClient.ConnectionHooks>,
  { url, token, onConnection, retryNow }: LocalClientOptions<E>
) =>
  Layer.suspend(() => {
    let connected = false
    let revoked = false
    const report = (connection: Connection) => {
      connected = connection.status === "live"
      notifySafely(() => onConnection?.(connection))
    }
    return client.pipe(
      Layer.provide(
        layerWebSocketProtocolNoDeps(
          url,
          proveAccess(service, url, token).pipe(Effect.mapError(cannotOpen)),
          ({ reason }) =>
            Effect.sync(() => {
              if (
                reason._tag === "SocketOpenError" &&
                reason.cause instanceof AccessUnproven &&
                !reason.cause.unreachable
              ) {
                revoked = reason.cause.revoked === true
                report(
                  revoked ? { status: "revoked" } : { status: "unproven", step: reason.cause.step }
                )
              } else report({ status: "retrying" })
            }),
          (retryNow ?? new RetryNow()).policy.pipe(Schedule.while(() => !revoked))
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

/** A typed client for the client ↔ Agent Manager RPC group. */
export class AgentManagerClient extends Context.Service<
  AgentManagerClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof ClientManagerRpcs>, RpcClientError.RpcClientError>
>()("kunkodo/client/AgentManagerClient") {
  static readonly layerNoDeps = <E = never>(options: AgentManagerOptions<E>) =>
    authenticatedClient(
      "agent-manager",
      Layer.effect(AgentManagerClient, RpcClient.make(ClientManagerRpcs)),
      options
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
