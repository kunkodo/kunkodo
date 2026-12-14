import { ClientManagerRpcs } from "@kunkodo/protocol"
import { Context, Layer } from "effect"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { layerWebSocketProtocol } from "./WebSocketProtocol.ts"

/** A typed client for the client ↔ Agent Manager RPC group. */
export class AgentManagerClient extends Context.Service<
  AgentManagerClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof ClientManagerRpcs>, RpcClientError.RpcClientError>
>()("kunkodo/client/AgentManagerClient") {
  /** Connects to the Agent Manager's RPC endpoint, e.g. `ws://localhost:7420/rpc`. */
  static readonly layer = (url: string): Layer.Layer<AgentManagerClient> =>
    Layer.effect(AgentManagerClient, RpcClient.make(ClientManagerRpcs)).pipe(
      Layer.provide(layerWebSocketProtocol(url))
    )
}
