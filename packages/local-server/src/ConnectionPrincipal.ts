import type { MachineId, ManagerId, MemberId } from "@kunkodo/protocol"
import { Context } from "effect"

export type MachinePrincipal = {
  readonly type: "machine"
  readonly machineId: MachineId
  readonly memberId: MemberId
  /**
   * How the machine's Agent Manager named itself at enrolment, if it did.
   * Claimed and not proven, and two machines can claim one: a name for the
   * reader of a record, never what a write is allowed by.
   */
  readonly managerId?: ManagerId
}

export type Principal = { readonly type: "local" } | MachinePrincipal

/** Set by the HTTP guard after checking the connection's proof. */
export class ConnectionPrincipal extends Context.Service<ConnectionPrincipal, Principal>()(
  "kunkodo/local-server/ConnectionPrincipal"
) {}
