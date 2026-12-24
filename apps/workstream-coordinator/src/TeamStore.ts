import type { PrivateFileError } from "@kunkodo/data-directory"
import type { Principal } from "@kunkodo/local-server"
import {
  type AgentName,
  ChangeCursor,
  type Enrollment,
  type ForgeAccount,
  ForgeAccountsRevisionConflict,
  type IdempotencyKey,
  Invitation,
  type InvitationId,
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
import { SecureRandom } from "effect/crypto"
import { Base64Url } from "effect/encoding"
import { SqlClient, type SqlError } from "effect/sql"
import { createHash } from "node:crypto"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { makeWrites } from "./Keyed.ts"
import { MachineConnections } from "./MachineConnections.ts"
import { machineOf } from "./SessionMachines.ts"
import { makeTeamRows } from "./TeamRows.ts"

const invitationLifetime = 24 * 60 * 60 * 1000
const hash = (code: string) => createHash("sha256").update(code).digest("hex")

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
  const random = yield* SecureRandom.SecureRandom
  const ids = yield* IdGenerator
  const feed = yield* ChangeFeed
  const connections = yield* MachineConnections
  const rows = makeTeamRows(sql)
  const append = makeAppendChange(sql)
  const { keyed, unkeyed } = makeWrites("TeamStore", sql, feed)

  const keepMember = Effect.fnUntraced(function* (member: Member, now: number, actor?: MemberId) {
    yield* rows.saveMember(member)
    const { cursor } = yield* append(
      {
        type: "member",
        member,
        ...(actor === undefined ? {} : { actor })
      },
      now
    )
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

  const readActor = Effect.fn("TeamStore.actor")(
    function* (principal: Principal) {
      return yield* findActor(principal)
    },
    Effect.catchTags(teamFailures("actor"))
  )

  const list = Effect.fn("TeamStore.list")(
    function* (principal: Principal) {
      yield* sql.onDialectOrElse({
        pg: () => sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
        orElse: () => Effect.void
      })
      const { id: memberId, role } = yield* findActor(principal)
      const local = Option.getOrUndefined(yield* rows.localMember)
      return {
        members: yield* rows.members,
        machines: yield* rows.machines,
        self: {
          memberId,
          role,
          ...(principal.type === "machine" ? { machineId: principal.machineId } : {})
        },
        ...(local === undefined ? {} : { localMemberId: local.id })
      }
    },
    sql.withTransaction,
    Effect.catchTags(teamFailures("list"))
  )

  const credential = Effect.fn("TeamStore.credential")(
    function* (id: MachineId) {
      const found = Option.getOrUndefined(yield* rows.credential(id))
      if (found === undefined) return undefined
      const { managerId, ...proven } = found
      return managerId === null ? proven : { ...proven, managerId }
    },
    Effect.catchTags(teamFailures("credential"))
  )

  const logInvitation = Effect.fnUntraced(function* (
    invitation: Invitation,
    now: number,
    actor?: MemberId
  ) {
    const { cursor } = yield* append(
      {
        type: "invitation",
        invitation,
        ...(actor === undefined ? {} : { actor })
      },
      now
    )
    return { invitation, cursor }
  })

  const keepInvitation = Effect.fnUntraced(function* (
    code: string,
    now: number,
    forWhom: Pick<Invitation, "name" | "memberId" | "role" | "invitedBy" | "invitedByMachine">
  ) {
    const invitation: Invitation = {
      ...forWhom,
      id: yield* ids.invitationId,
      created: now,
      expires: now + invitationLifetime
    }
    yield* rows.createInvitation({ invitation, hash: hash(code) })
    return yield* logInvitation(invitation, now, invitation.invitedBy)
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
        for (const invitation of yield* rows.expireBootstrap(now)) {
          yield* logInvitation(invitation, now)
        }
        if (writeAdminCode !== undefined && !(yield* rows.legacyRecord)) {
          const code = Base64Url.encode(yield* random.randomBytes(16))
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

  const activeInvitation = Effect.fnUntraced(function* (codeHash: string) {
    const now = yield* Clock.currentTimeMillis
    const invitation = Option.getOrUndefined(yield* rows.findInvitation(codeHash))
    if (invitation === undefined || invitation.used !== undefined || invitation.expires <= now) {
      return yield* new EnrollmentRefused()
    }
    return { invitation, now }
  })

  const enroll = Effect.fn("TeamStore.enroll")(
    function* (input: Enrollment) {
      const codeHash = hash(input.code)
      // Most refusals never enter the write transaction. Re-read after taking
      // its lock because another request or an admin may have used the code.
      yield* activeInvitation(codeHash)
      return yield* unkeyed(
        "enroll",
        Effect.gen(function* () {
          const { invitation, now } = yield* activeInvitation(codeHash)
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
              now,
              memberId
            )
            if (bootstrap) yield* keepLocalMember(memberId)
          } else {
            const member = Option.getOrUndefined(yield* rows.findMember(memberId))
            if (member === undefined || member.revoked !== undefined)
              return yield* new EnrollmentRefused()
          }
          const machineId = yield* ids.machineId
          const secret = Base64Url.encode(yield* random.randomBytes(32))
          const { label, managerId } = input
          const machine = {
            id: machineId,
            memberId,
            label,
            created: now,
            ...(managerId === undefined ? {} : { managerId })
          }
          yield* rows.createMachine({ machine, secret })
          yield* append({ type: "machine", machine, actor: memberId }, now)
          yield* rows.useInvitation({ id: invitation.id, memberId, now })
          yield* logInvitation({ ...invitation, memberId, used: now }, now, memberId)
          return { machineId, secret }
        })
      )
    },
    Effect.catchTags(teamFailures("enroll"))
  )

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
        { scope: { member: id }, machine: machineOf(principal), key },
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
          const issuer = {
            invitedBy: memberId,
            ...(principal.type === "machine" ? { invitedByMachine: principal.machineId } : {})
          }
          code = Base64Url.encode(yield* random.randomBytes(16))
          return yield* keepInvitation(
            code,
            now,
            name === undefined
              ? { ...issuer, memberId, name: member.name, role: member.role }
              : { ...issuer, name, role: "member" }
          )
        })
    )
    // Only the first reply can carry a code. The keyed receipt contains none.
    const answer: typeof InvitationReceipt.Type & { readonly code?: string } =
      code === undefined ? receipt : { ...receipt, code }
    return answer
  })

  const expireInvitations = Effect.fnUntraced(function* (
    target: Parameters<typeof rows.expireInvitations>[0],
    actor: MemberId
  ) {
    const expired = yield* rows.expireInvitations(target)
    return yield* Effect.forEach(expired, (invitation) =>
      logInvitation(invitation, target.now, actor)
    )
  })

  const withdrawInvitation = (
    principal: Principal,
    key: IdempotencyKey,
    invitationId: InvitationId
  ) =>
    changeTeam("WithdrawInvitation", InvitationReceipt, principal, key, true, (actor) =>
      Effect.gen(function* () {
        const [receipt] = yield* expireInvitations(
          { invitationId, now: yield* Clock.currentTimeMillis },
          actor
        )
        if (receipt === undefined) return yield* new TeamRecordNotFound({ record: "invitation" })
        return receipt
      })
    )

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
    changeTeam("ChangeMemberRole", MemberReceipt, principal, key, true, (actor) =>
      Effect.gen(function* () {
        const member = yield* activeMember(id)
        const now = yield* Clock.currentTimeMillis
        if (member.role === "admin" && role === "member") {
          yield* keepAnAdmin(member)
          yield* expireInvitations({ invitedBy: id, onlyNewMembers: true, now }, actor)
        }
        return yield* keepMember({ ...member, role }, now, actor)
      })
    )

  const rename = (principal: Principal, key: IdempotencyKey, name: string) =>
    changeTeam("RenameSelf", MemberReceipt, principal, key, false, (id) =>
      Effect.gen(function* () {
        const member = yield* activeMember(id)
        return yield* keepMember({ ...member, name }, yield* Clock.currentTimeMillis, id)
      })
    )

  const revokeMachines = Effect.fnUntraced(function* (
    target: Parameters<typeof rows.revokeMachines>[0],
    actor: MemberId
  ) {
    const machines = yield* rows.revokeMachines(target)
    return yield* Effect.forEach(machines, (machine) =>
      Effect.gen(function* () {
        yield* sql.afterCommit(connections.revoke(machine.id))
        const { cursor } = yield* append({ type: "machine", machine, actor }, target.now)
        return { machine, cursor }
      })
    )
  })

  const revokeMachine = (principal: Principal, key: IdempotencyKey, machineId: MachineId) =>
    changeTeam("RevokeMachine", MachineReceipt, principal, key, true, (actor) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        // Append expiry changes first so the machine receipt covers the whole batch.
        yield* expireInvitations({ invitedByMachine: machineId, now }, actor)
        const [receipt] = yield* revokeMachines({ machineId, now }, actor)
        if (receipt === undefined) return yield* new TeamRecordNotFound({ record: "machine" })
        return receipt
      })
    )

  const revokeMember = (principal: Principal, key: IdempotencyKey, id: MemberId) =>
    changeTeam("RevokeMember", MemberReceipt, principal, key, true, (actor) =>
      Effect.gen(function* () {
        const member = yield* activeMember(id)
        yield* keepAnAdmin(member)
        const now = yield* Clock.currentTimeMillis
        yield* expireInvitations({ invitedBy: id, now }, actor)
        yield* revokeMachines({ memberId: id, now }, actor)
        return yield* keepMember({ ...member, revoked: now }, now, actor)
      })
    )

  // Whole, so an account whose write token is gone goes with it. Only from the
  // revision expected: one that arrives after a later report would bring back
  // what that one took away. Nothing of it is in the change log: an event names
  // the member it is of.
  const reportForgeAccounts = (
    principal: Principal,
    {
      expectedRevision,
      accounts
    }: { readonly expectedRevision: number; readonly accounts: ReadonlyArray<ForgeAccount> }
  ) =>
    unkeyed(
      "reportForgeAccounts",
      Effect.gen(function* () {
        const { id: memberId } = yield* findActor(principal)
        const machine = machineOf(principal)
        const current = yield* rows.forgeReportRevision(machine)
        if (current !== expectedRevision)
          return yield* new ForgeAccountsRevisionConflict({ revision: current })
        const revision = current + 1
        yield* rows.keepForgeReport({ machine, revision })
        yield* rows.forgetForgeAccounts(machine)
        for (const account of accounts)
          yield* rows.keepForgeAccount({ ...account, machine, memberId })
        return { revision }
      })
    ).pipe(Effect.catchTags(teamFailures("reportForgeAccounts")))

  return {
    reportForgeAccounts,
    initialize,
    enroll,
    list,
    actor: readActor,
    credential,
    invite,
    withdrawInvitation,
    changeRole,
    rename,
    revokeMachine,
    revokeMember
  }
})

export class TeamStore extends Context.Service<TeamStore, Effect.Success<typeof makeTeamStore>>()(
  "kunkodo/workstream-coordinator/TeamStore"
) {
  static readonly layer = Layer.effect(TeamStore, makeTeamStore).pipe(
    Layer.provide(SecureRandom.layerWebCrypto)
  )
}
