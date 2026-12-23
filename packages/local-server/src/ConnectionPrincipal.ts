import type { MachineId, MemberId } from "@kunkodo/protocol"
import { Context } from "effect"

export type MachinePrincipal = {
  readonly type: "machine"
  readonly machineId: MachineId
  readonly memberId: MemberId
}

export type Principal = { readonly type: "local" } | MachinePrincipal

/** Set by the HTTP guard after checking the connection's proof. */
export class ConnectionPrincipal extends Context.Service<ConnectionPrincipal, Principal>()(
  "kunkodo/local-server/ConnectionPrincipal"
) {}
