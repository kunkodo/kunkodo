// A team as its Coordinator's record has it, for stories only.
import {
  type Invitation,
  InvitationId,
  type Machine,
  MachineId,
  type Member,
  MemberId
} from "@kunkodo/protocol"
import type { FakeTeam } from "./fakeCoordinator.ts"
import { now } from "./fixtures.ts"

const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-7000-8000-${n.toString(16).padStart(12, "0")}`
export const memberId = (n: number) => MemberId.make(uuid("01a2800b", n))
export const machineId = (n: number) => MachineId.make(uuid("01a2800c", n))

const day = 86_400_000

/** The reader, an admin, and the first member. */
export const ada: Member = {
  id: memberId(1),
  name: "Ada Lovelace",
  role: "admin",
  created: now - 20 * day
}
/** A teammate, who has changed their name since they joined. */
export const grace: Member = {
  id: memberId(2),
  name: "Grace Hopper",
  role: "member",
  created: now - 12 * day
}
export const edsger: Member = {
  id: memberId(3),
  name: "Edsger",
  role: "member",
  created: now - 11 * day,
  revoked: now - 2 * day
}

/** The machine the reader is on. */
export const adasDesk: Machine = {
  id: machineId(1),
  memberId: ada.id,
  label: "ada-desk",
  created: now - 20 * day
}
export const adasLaptop: Machine = {
  id: machineId(2),
  memberId: ada.id,
  label: "ada-travel",
  created: now - 6 * day
}
export const gracesLaptop: Machine = {
  id: machineId(3),
  memberId: grace.id,
  label: "grace-macbook",
  created: now - 12 * day
}
export const edsgersDesk: Machine = {
  id: machineId(4),
  memberId: edsger.id,
  label: "edsger-desk",
  created: now - 11 * day,
  revoked: now - 2 * day
}

export const members = [ada, grace, edsger]
export const machines = [adasDesk, adasLaptop, gracesLaptop, edsgersDesk]

const invitationId = (n: number) => InvitationId.make(uuid("01a2800d", n))

/** A person invited, whose code is still good; and one's own next machine. */
export const invitations: ReadonlyArray<Invitation> = [
  {
    id: invitationId(1),
    invitedBy: ada.id,
    invitedByMachine: adasDesk.id,
    name: "Barbara Liskov",
    role: "member",
    created: now - day / 2,
    expires: now + day / 2
  },
  {
    id: invitationId(2),
    invitedBy: grace.id,
    invitedByMachine: gracesLaptop.id,
    memberId: grace.id,
    name: grace.name,
    role: "member",
    created: now - day / 4,
    expires: now + (3 * day) / 4
  }
]

/** The team as Ada's desk has joined it. */
export const team: FakeTeam = {
  members,
  machines,
  self: { memberId: ada.id, machineId: adasDesk.id }
}

/** A Coordinator of the engineer's own: one member, on the machine that runs it. */
export const solo: FakeTeam = { members: [ada], self: { memberId: ada.id } }
