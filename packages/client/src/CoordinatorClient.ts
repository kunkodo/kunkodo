import { ClientCoordinatorRpcs } from "@kunkodo/protocol"
import { Context, Layer } from "effect"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { layerWebSocketProtocol } from "./WebSocketProtocol.ts"

/** A typed client for the client ↔ Workstream Coordinator RPC group. */
export class CoordinatorClient extends Context.Service<
  CoordinatorClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof ClientCoordinatorRpcs>, RpcClientError.RpcClientError>
>()("kunkodo/client/CoordinatorClient") {
  /** Connects to the Coordinator's client RPC endpoint, e.g. `ws://localhost:7430/rpc/client`. */
  static readonly layer = (url: string): Layer.Layer<CoordinatorClient> =>
    Layer.effect(CoordinatorClient, RpcClient.make(ClientCoordinatorRpcs)).pipe(
      Layer.provide(layerWebSocketProtocol(url))
    )
}
