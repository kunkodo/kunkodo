import { Schema } from "effect"
import { AccessNonce } from "./ClientAccess.ts"
import { InvitationId, MachineId, ManagerId, MemberId } from "./Ids.ts"
import { Timestamp } from "./Session.ts"
import { AgentName } from "./Workstream.ts"

export const MemberRole = Schema.Literals(["admin", "member"])
export type MemberRole = typeof MemberRole.Type

export const TeamIdentity = Schema.Struct({
  memberId: MemberId,
  role: MemberRole,
  machineId: Schema.optionalKey(MachineId)
})
export type TeamIdentity = typeof TeamIdentity.Type

export const Member = Schema.Struct({
  id: MemberId,
  name: AgentName,
  role: MemberRole,
  created: Timestamp,
  revoked: Schema.optionalKey(Timestamp)
})
export type Member = typeof Member.Type

export const Machine = Schema.Struct({
  id: MachineId,
  memberId: MemberId,
  managerId: Schema.optionalKey(ManagerId),
  label: AgentName,
  created: Timestamp,
  revoked: Schema.optionalKey(Timestamp)
})
export type Machine = typeof Machine.Type

/** The public record of an invitation. Neither the code nor its hash belongs here. */
export const Invitation = Schema.Struct({
  id: InvitationId,
  invitedBy: Schema.optionalKey(MemberId),
  invitedByMachine: Schema.optionalKey(MachineId),
  name: Schema.optionalKey(AgentName),
  memberId: Schema.optionalKey(MemberId),
  role: MemberRole,
  created: Timestamp,
  expires: Timestamp,
  used: Schema.optionalKey(Timestamp)
})
export type Invitation = typeof Invitation.Type

/** 128 random bits, encoded as unpadded base64url. */
export const InvitationCode = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/))

export const enrollmentPath = "/access/enroll"
export const Enrollment = Schema.Struct({
  code: InvitationCode,
  label: AgentName,
  managerId: Schema.optionalKey(ManagerId),
  // The first admin names themselves. Other invitations already name a person.
  name: Schema.optionalKey(AgentName)
})
export type Enrollment = typeof Enrollment.Type

/** What enrolment answers, and what the machine's credential file holds. */
export const MachineCredential = Schema.Struct({
  machineId: MachineId,
  secret: AccessNonce
})
export type MachineCredential = typeof MachineCredential.Type

export class TeamAccessDenied extends Schema.TaggedError<
  TeamAccessDenied,
  { readonly brand: unique symbol }
>()("TeamAccessDenied", {
  reason: Schema.Literals(["member_required", "admin_required", "local_required", "last_admin"])
}) {}

export class TeamRecordNotFound extends Schema.TaggedError<
  TeamRecordNotFound,
  { readonly brand: unique symbol }
>()("TeamRecordNotFound", { record: Schema.Literals(["member", "machine", "invitation"]) }) {}
