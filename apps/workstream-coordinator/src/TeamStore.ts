import type { PrivateFileError } from "@kunkodo/data-directory"
import type { Principal } from "@kunkodo/local-server"
import {
  type AgentName,
  ChangeCursor,
  type Enrollment,
  type IdempotencyKey,
  Invitation,
  type MachineId,
  Machine,
  type MemberId,
  Member,
  type MemberRole,
  StoreError,
  TeamAccessDenied,
  TeamRecordNotFound
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, type SqlError } from "effect/sql"
import { createHash, randomBytes } from "node:crypto"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange, ownTransaction } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { makeWrites } from "./Keyed.ts"
import { MachineConnections } from "./MachineConnections.ts"
import { makeTeamRows } from "./TeamRows.ts"

const invitationLifetime = 24 * 60 * 60 * 1000
const hash = (code: string) => createHash("sha256").update(code).digest("hex")
const newCode = () => randomBytes(16).toString("base64url")

const MemberReceipt = Schema.Struct({ member: Member, cursor: ChangeCursor })
const MachineReceipt = Schema.Struct({ machine: Machine, cursor: ChangeCursor })
const InvitationReceipt = Schema.Struct({ invitation: Invitation, cursor: ChangeCursor })

export class EnrollmentRefused extends Schema.TaggedError<
  EnrollmentRefused,
  { readonly brand: unique symbol }
>()("EnrollmentRefused", {}) {}

// A database error or a schema issue here may quote a credential. Log only the operation.
const teamFailures = (operation: string) => {
  const fail = () => {
    const message = `TeamStore.${operation} failed`
    return Effect.logError(message).pipe(Effect.andThen(new StoreError({ message })))
  }
  return { SqlError: fail, SchemaError: fail }
}

const makeTeamStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const ids = yield* IdGenerator
  const feed = yield* ChangeFeed
  const connections = yield* MachineConnections
  const rows = makeTeamRows(sql)
  const append = makeAppendChange(sql)
  const { keyed, unkeyed } = makeWrites("TeamStore", sql, feed)

  const keepMember = Effect.fnUntraced(function* (member: Member, now: number) {
    yield* rows.saveMember(member)
    const { cursor } = yield* append({ type: "member", member }, now)
    return { member, cursor }
  })

  const keepLocalMember = Effect.fnUntraced(function* (memberId: MemberId) {
    yield* sql`INSERT INTO local_member (singleton, member_id) VALUES (1, ${memberId})`
    // Old clients retry the same writes against the first member's scope.
    yield* sql`UPDATE idempotency_keys SET scope = ${`member:${memberId}`} WHERE scope = 'client'`
  })

  const findActor = Effect.fnUntraced(function* (principal: Principal, admin = false) {
    const found =
      principal.type === "local"
        ? yield* rows.localMember
        : yield* Effect.gen(function* () {
            const machine = Option.getOrUndefined(yield* rows.findMachine(principal.machineId))
            if (
              machine === undefined ||
              machine.revoked !== undefined ||
              machine.memberId !== principal.memberId
            ) {
              return Option.none<Member>()
            }
            return yield* rows.findMember(machine.memberId)
          })
    const member = Option.getOrUndefined(found)
    if (member === undefined || member.revoked !== undefined) {
      return yield* new TeamAccessDenied({ reason: "member_required" })
    }
    if (admin && member.role !== "admin") {
      return yield* new TeamAccessDenied({ reason: "admin_required" })
    }
    return member
  })

  const actor = Effect.fn("TeamStore.actor")(
    function* (principal: Principal) {
      return yield* findActor(principal)
    },
    Effect.catchTags(teamFailures("actor"))
  )

  const list = Effect.fn("TeamStore.list")(
    function* (principal: Principal) {
      yield* findActor(principal)
      return { members: yield* rows.members, machines: yield* rows.machines }
    },
    ownTransaction(sql),
    Effect.catchTags(teamFailures("list"))
  )

  const credential = Effect.fn("TeamStore.credential")(
    function* (id: MachineId) {
      return Option.getOrUndefined(yield* rows.credential(id))
    },
    Effect.catchTags(teamFailures("credential"))
  )

  const keepInvitation = Effect.fnUntraced(function* (
    code: string,
    now: number,
    forWhom: Pick<Invitation, "name" | "memberId" | "role">
  ) {
    const invitation: Invitation = {
      ...forWhom,
      id: yield* ids.invitationId,
      created: now,
      expires: now + invitationLifetime
    }
    yield* rows.createInvitation({ invitation, hash: hash(code) })
    const { cursor } = yield* append({ type: "invitation", invitation }, now)
    return { invitation, cursor }
  })

  const initialize = <R = never>(
    name: string,
    writeAdminCode?: (code: string) => Effect.Effect<void, PrivateFileError, R>
  ) =>
    unkeyed(
      "initialize",
      Effect.gen(function* () {
        // The local member is assigned once. A revoked one still counts.
        if (Option.isSome(yield* rows.localMember)) return
        const now = yield* Clock.currentTimeMillis
        if (writeAdminCode !== undefined) {
          for (const invitation of yield* rows.expireBootstrap(now)) {
            yield* append({ type: "invitation", invitation }, now)
          }
          const code = newCode()
          yield* keepInvitation(code, now, { role: "admin" })
          // The file must exist before the code can commit. A restart before
          // commit replaces the unusable file while the Coordinator is empty.
          yield* writeAdminCode(code)
          return
        }
        const id = yield* ids.memberId
        yield* keepMember({ id, name, role: "admin", created: now }, now)
        yield* keepLocalMember(id)
      })
    ).pipe(Effect.catchTags(teamFailures("initialize")))

  const enroll = (input: Enrollment) =>
    unkeyed(
      "enroll",
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const invitation = Option.getOrUndefined(yield* rows.findInvitation(hash(input.code)))
        if (
          invitation === undefined ||
          invitation.used !== undefined ||
          invitation.expires <= now
        ) {
          return yield* new EnrollmentRefused()
        }
        let memberId = invitation.memberId
        if (memberId === undefined) {
          const bootstrap = invitation.role === "admin"
          if (bootstrap && Option.isSome(yield* rows.localMember))
            return yield* new EnrollmentRefused()
          memberId = yield* ids.memberId
          yield* keepMember(
            {
              id: memberId,
              name: invitation.name ?? input.name ?? input.label,
              role: invitation.role,
              created: now
            },
            now
          )
          if (bootstrap) yield* keepLocalMember(memberId)
        } else {
          const member = Option.getOrUndefined(yield* rows.findMember(memberId))
          if (member === undefined || member.revoked !== undefined)
            return yield* new EnrollmentRefused()
        }
        const machineId = yield* ids.machineId
        const secret = randomBytes(32).toString("base64url")
        const { label, managerId } = input
        const machine = {
          id: machineId,
          memberId,
          label,
          created: now,
          ...(managerId === undefined ? {} : { managerId })
        }
        yield* rows.createMachine({ machine, secret })
        yield* append({ type: "machine", machine }, now)
        yield* rows.useInvitation({ id: invitation.id, memberId, now })
        yield* append(
          { type: "invitation", invitation: { ...invitation, memberId, used: now } },
          now
        )
        return { machineId, secret }
      })
    ).pipe(Effect.catchTags(teamFailures("enroll")))

  const changeTeam = <A, I>(
    operation: string,
    receipt: Schema.Codec<A, I>,
    principal: Principal,
    key: IdempotencyKey,
    admin: boolean,
    write: (
      actorId: MemberId
    ) => Effect.Effect<
      A,
      SqlError.SqlError | Schema.SchemaError | TeamAccessDenied | TeamRecordNotFound
    >
  ) =>
    Effect.gen(function* () {
      const { id } = yield* findActor(principal)
      return yield* keyed(
        operation,
        receipt,
        { scope: { member: id }, key },
        write(id),
        findActor(principal, admin).pipe(Effect.asVoid)
      )
    }).pipe(Effect.catchTags(teamFailures(operation)))

  const invite = Effect.fn("TeamStore.invite")(function* (
    principal: Principal,
    key: IdempotencyKey,
    name?: typeof AgentName.Type
  ) {
    let code: string | undefined
    const receipt = yield* changeTeam(
      "Invite",
      InvitationReceipt,
      principal,
      key,
      name !== undefined,
      (memberId) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const member = yield* findActor(principal)
          code = newCode()
          return yield* keepInvitation(
            code,
            now,
            name === undefined
              ? { memberId, name: member.name, role: member.role }
              : { name, role: "member" }
          )
        })
    )
    // Only the first reply can carry a code. The keyed receipt contains none.
    const answer: typeof InvitationReceipt.Type & { readonly code?: string } =
      code === undefined ? receipt : { ...receipt, code }
    return answer
  })

  const activeMember = Effect.fnUntraced(function* (id: MemberId) {
    const member = Option.getOrUndefined(yield* rows.findMember(id))
    if (member === undefined || member.revoked !== undefined) {
      return yield* new TeamRecordNotFound({ record: "member" })
    }
    return member
  })

  const keepAnAdmin = Effect.fnUntraced(function* ({ id, role }: Member) {
    if (role === "admin" && Option.isNone(yield* rows.hasAnotherAdmin(id))) {
      return yield* new TeamAccessDenied({ reason: "last_admin" })
    }
  })

  const changeRole = (principal: Principal, key: IdempotencyKey, id: MemberId, role: MemberRole) =>
    changeTeam("ChangeMemberRole", MemberReceipt, principal, key, true, () =>
      Effect.gen(function* () {
        const member = yield* activeMember(id)
        if (role !== "admin") yield* keepAnAdmin(member)
        return yield* keepMember({ ...member, role }, yield* Clock.currentTimeMillis)
      })
    )

  const rename = (principal: Principal, key: IdempotencyKey, name: string) =>
    changeTeam("RenameSelf", MemberReceipt, principal, key, false, (id) =>
      Effect.gen(function* () {
        const member = yield* activeMember(id)
        return yield* keepMember({ ...member, name }, yield* Clock.currentTimeMillis)
      })
    )

  const revokeMachines = Effect.fnUntraced(function* (
    target: Parameters<typeof rows.revokeMachines>[0]
  ) {
    const machines = yield* rows.revokeMachines(target)
    return yield* Effect.forEach(machines, (machine) =>
      Effect.gen(function* () {
        yield* sql.afterCommit(connections.revoke(machine.id))
        const { cursor } = yield* append({ type: "machine", machine }, target.now)
        return { machine, cursor }
      })
    )
  })

  const revokeMachine = (principal: Principal, key: IdempotencyKey, machineId: MachineId) =>
    changeTeam("RevokeMachine", MachineReceipt, principal, key, true, () =>
      Effect.gen(function* () {
        const [receipt] = yield* revokeMachines({ machineId, now: yield* Clock.currentTimeMillis })
        if (receipt === undefined) return yield* new TeamRecordNotFound({ record: "machine" })
        return receipt
      })
    )

  const revokeMember = (principal: Principal, key: IdempotencyKey, id: MemberId) =>
    changeTeam("RevokeMember", MemberReceipt, principal, key, true, () =>
      Effect.gen(function* () {
        const member = yield* activeMember(id)
        yield* keepAnAdmin(member)
        const now = yield* Clock.currentTimeMillis
        yield* revokeMachines({ memberId: id, now })
        return yield* keepMember({ ...member, revoked: now }, now)
      })
    )

  return {
    initialize,
    enroll,
    list,
    actor,
    credential,
    invite,
    changeRole,
    rename,
    revokeMachine,
    revokeMember
  }
})

export class TeamStore extends Context.Service<TeamStore, Effect.Success<typeof makeTeamStore>>()(
  "kunkodo/workstream-coordinator/TeamStore"
) {
  static readonly layer = Layer.effect(TeamStore, makeTeamStore)
}
