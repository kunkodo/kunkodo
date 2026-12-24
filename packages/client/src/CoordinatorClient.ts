import { ClientCoordinatorRpcs, type MachineId } from "@kunkodo/protocol"
import { Context, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc"
import { Socket } from "effect/socket"
import { authenticatedClient, type LocalClientOptions, rpcUrl } from "./AgentManagerClient.ts"

export interface CoordinatorTarget {
  readonly address: string
  readonly machineId?: MachineId
}

export type CoordinatorOptions<E = never> = LocalClientOptions<E> & {
  readonly target?: CoordinatorTarget
}
export const coordinatorRpcUrl = (address: string): string => rpcUrl(address, "/rpc/client")

/** A typed client for the client ↔ Workstream Coordinator RPC group. */
export class CoordinatorClient extends Context.Service<
  CoordinatorClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof ClientCoordinatorRpcs>, RpcClientError.RpcClientError>
>()("kunkodo/client/CoordinatorClient") {
  static readonly layerNoDeps = <E = never>(options: CoordinatorOptions<E>) =>
    authenticatedClient(
      "workstream-coordinator",
      Layer.effect(CoordinatorClient, RpcClient.make(ClientCoordinatorRpcs)),
      options
    )

  static readonly layer = <E = never>(options: CoordinatorOptions<E>) =>
    CoordinatorClient.layerNoDeps(options).pipe(
      Layer.provide([FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal])
    )
}
