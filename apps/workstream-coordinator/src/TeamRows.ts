import {
  AccessNonce,
  AgentName,
  ForgeAccount,
  Invitation,
  InvitationId,
  Machine,
  MachineId,
  ManagerId,
  Member,
  MemberId,
  NamedMember,
  Timestamp
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import { OwningMachine } from "./SessionMachines.ts"

const MemberRow = Schema.Struct({ ...Member.fields, revoked: Schema.NullOr(Timestamp) })
const MachineRow = Schema.Struct({
  ...Machine.fields,
  managerId: Schema.NullOr(ManagerId),
  revoked: Schema.NullOr(Timestamp)
})
const InvitationRow = Schema.Struct({
  ...Invitation.fields,
  invitedBy: Schema.NullOr(MemberId),
  invitedByMachine: Schema.NullOr(MachineId),
  name: Schema.NullOr(AgentName),
  memberId: Schema.NullOr(MemberId),
  used: Schema.NullOr(Timestamp)
})

const memberOf = ({ revoked, ...row }: typeof MemberRow.Type): Member =>
  revoked === null ? row : { ...row, revoked }

const machineOf = ({ revoked, managerId, ...row }: typeof MachineRow.Type): Machine => ({
  ...row,
  ...(revoked === null ? {} : { revoked }),
  ...(managerId === null ? {} : { managerId })
})

const invitationOf = ({
  invitedBy,
  invitedByMachine,
  name,
  memberId,
  used,
  ...row
}: typeof InvitationRow.Type): Invitation => ({
  ...row,
  ...(invitedBy === null ? {} : { invitedBy }),
  ...(invitedByMachine === null ? {} : { invitedByMachine }),
  ...(name === null ? {} : { name }),
  ...(memberId === null ? {} : { memberId }),
  ...(used === null ? {} : { used })
})

/** What a machine's reports are counted by: a key cannot be null. */
const reporter = (machine: string | null) => machine ?? "local"

export const makeTeamRows = (sql: SqlClient.SqlClient) => {
  const machineColumns = sql.literal(
    'id, member_id AS "memberId", manager_id AS "managerId", label, created, revoked'
  )
  const invitationColumns = sql.literal(
    'id, invited_by AS "invitedBy", invited_by_machine AS "invitedByMachine", name, member_id AS "memberId", role, created, expires, used'
  )
  // A bootstrap invitation itself writes to the log. Its presence identifies
  // a team that is still awaiting its original member on restart.
  const legacyRecord = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ present: Schema.Literal(1) }),
    execute: () => sql`
      SELECT 1 AS present FROM changes WHERE cursor = 1
        AND NOT EXISTS (SELECT 1 FROM invitations WHERE invited_by IS NULL)
    `
  })(undefined).pipe(Effect.map(Option.isSome))

  const members = SqlSchema.findAll({
    Request: Schema.Void,
    Result: MemberRow,
    execute: () => sql`SELECT id, name, role, created, revoked FROM members ORDER BY created, id`
  })(undefined).pipe(Effect.map((rows) => rows.map(memberOf)))

  const findMember = SqlSchema.findOneOption({
    Request: MemberId,
    Result: MemberRow,
    execute: (id) => sql`SELECT id, name, role, created, revoked FROM members WHERE id = ${id}`
  })

  const localMember = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: MemberRow,
    execute: () => sql`
      SELECT id, name, role, created, revoked FROM members
      JOIN local_member ON local_member.member_id = members.id
    `
  })(undefined).pipe(Effect.map(Option.map(memberOf)))

  const saveMember = SqlSchema.void({
    Request: Member,
    execute: ({ id, name, role, created, revoked }) => sql`
      INSERT INTO members (id, name, role, created, revoked)
      VALUES (${id}, ${name}, ${role}, ${created}, ${revoked ?? null})
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, role = excluded.role, revoked = excluded.revoked
    `
  })

  const hasAnotherAdmin = SqlSchema.findOneOption({
    Request: MemberId,
    Result: Schema.Struct({ id: MemberId }),
    execute: (id) => sql`
      SELECT id FROM members WHERE id <> ${id} AND role = 'admin' AND revoked IS NULL LIMIT 1
    `
  })

  const machines = SqlSchema.findAll({
    Request: Schema.Void,
    Result: MachineRow,
    execute: () => sql`SELECT ${machineColumns} FROM machines ORDER BY created, id`
  })(undefined).pipe(Effect.map((rows) => rows.map(machineOf)))

  const findMachine = SqlSchema.findOneOption({
    Request: MachineId,
    Result: MachineRow,
    execute: (id) => sql`SELECT ${machineColumns} FROM machines WHERE id = ${id}`
  })

  const credential = SqlSchema.findOneOption({
    Request: MachineId,
    Result: Schema.Struct({
      memberId: MemberId,
      managerId: Schema.NullOr(ManagerId),
      secret: Schema.RedactedFromValue(AccessNonce)
    }),
    execute: (id) => sql`
      SELECT m.member_id AS "memberId", m.manager_id AS "managerId", m.secret FROM machines m
      JOIN members p ON p.id = m.member_id
      WHERE m.id = ${id} AND m.revoked IS NULL AND p.revoked IS NULL
    `
  })

  const createMachine = SqlSchema.void({
    Request: Schema.Struct({ machine: Machine, secret: AccessNonce }),
    execute: ({ machine: m, secret }) => sql`
      INSERT INTO machines (id, member_id, manager_id, label, secret, created)
      VALUES (${m.id}, ${m.memberId}, ${m.managerId ?? null}, ${m.label}, ${secret}, ${m.created})
    `
  })

  const revokeMachines = SqlSchema.findAll({
    Request: Schema.Struct({
      memberId: Schema.optionalKey(MemberId),
      machineId: Schema.optionalKey(MachineId),
      now: Timestamp
    }),
    Result: MachineRow,
    execute: ({ memberId, machineId, now }) => sql`
      UPDATE machines SET revoked = ${now}
      WHERE revoked IS NULL AND
        ${machineId === undefined ? sql`member_id = ${memberId ?? null}` : sql`id = ${machineId}`}
      RETURNING ${machineColumns}
    `
  })

  const findInvitation = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: InvitationRow,
    execute: (hash) => sql`
      SELECT ${invitationColumns} FROM invitations WHERE code_hash = ${hash}
    `
  })

  const bootstrapInvitations = SqlSchema.findAll({
    Request: Timestamp,
    Result: InvitationRow,
    execute: (now) => sql`
      UPDATE invitations SET expires = ${now}
      WHERE invited_by IS NULL AND used IS NULL AND expires > ${now}
      RETURNING ${invitationColumns}
    `
  })

  const expireInvitations = SqlSchema.findAll({
    Request: Schema.Struct({
      invitationId: Schema.optionalKey(InvitationId),
      invitedBy: Schema.optionalKey(MemberId),
      invitedByMachine: Schema.optionalKey(MachineId),
      onlyNewMembers: Schema.optionalKey(Schema.Boolean),
      now: Timestamp
    }),
    Result: InvitationRow,
    execute: ({ invitationId, invitedBy, invitedByMachine, onlyNewMembers, now }) => {
      const match =
        invitationId !== undefined
          ? sql`id = ${invitationId}`
          : invitedByMachine !== undefined
            ? sql`invited_by_machine = ${invitedByMachine}`
            : sql`invited_by = ${invitedBy ?? null}`
      return sql`
        UPDATE invitations SET expires = ${now}
        WHERE used IS NULL AND expires > ${now}
          AND ${match}
          ${onlyNewMembers ? sql`AND member_id IS NULL` : sql.literal("")}
        RETURNING ${invitationColumns}
      `
    }
  })

  const createInvitation = SqlSchema.void({
    Request: Schema.Struct({ invitation: Invitation, hash: Schema.String }),
    execute: ({ invitation: i, hash }) => sql`
      INSERT INTO invitations
        (id, code_hash, invited_by, invited_by_machine, name, member_id, role, created, expires)
      VALUES (${i.id}, ${hash}, ${i.invitedBy ?? null}, ${i.invitedByMachine ?? null},
              ${i.name ?? null}, ${i.memberId ?? null}, ${i.role}, ${i.created}, ${i.expires})
    `
  })

  const useInvitation = SqlSchema.void({
    Request: Schema.Struct({ id: InvitationId, memberId: MemberId, now: Timestamp }),
    execute: ({ id, memberId, now }) => sql`
      UPDATE invitations SET member_id = ${memberId}, used = ${now} WHERE id = ${id}
    `
  })

  const forgetForgeAccounts = SqlSchema.void({
    Request: OwningMachine,
    execute: (machine) => sql`
      DELETE FROM forge_accounts
      WHERE ${machine === null ? sql`machine_id IS NULL` : sql`machine_id = ${machine}`}
    `
  })

  const findForgeReport = SqlSchema.findOneOption({
    Request: OwningMachine,
    Result: Schema.Struct({ revision: Schema.Natural }),
    execute: (machine) =>
      sql`SELECT revision FROM forge_account_reports WHERE machine = ${reporter(machine)}`
  })

  const keepForgeReport = SqlSchema.void({
    Request: Schema.Struct({ machine: OwningMachine, revision: Schema.Natural }),
    execute: ({ machine, revision }) => sql`
      INSERT INTO forge_account_reports (machine, revision)
      VALUES (${reporter(machine)}, ${revision})
      ON CONFLICT (machine) DO UPDATE SET revision = excluded.revision
    `
  })

  const keepForgeAccount = SqlSchema.void({
    Request: Schema.Struct({
      machine: OwningMachine,
      memberId: MemberId,
      ...ForgeAccount.fields
    }),
    execute: ({ machine, memberId, provider, host, accountId, login }) => sql`
      INSERT INTO forge_accounts (machine_id, member_id, provider, host, account_id, login)
      VALUES (${machine}, ${memberId}, ${provider}, ${host}, ${accountId}, ${login})
    `
  })

  /**
   * The members whose account this is, by what their machines last reported,
   * the longest there first. A revoked machine's report counts no more, nor
   * does a revoked member.
   */
  const membersOfAccount = SqlSchema.findAll({
    Request: Schema.Struct({
      provider: Schema.String,
      host: Schema.String,
      accountId: Schema.String
    }),
    Result: NamedMember,
    execute: ({ provider, host, accountId }) => sql`
      SELECT id, name FROM members
      WHERE revoked IS NULL AND id IN (
        SELECT accounts.member_id FROM forge_accounts AS accounts
        LEFT JOIN machines ON machines.id = accounts.machine_id
        WHERE accounts.provider = ${provider} AND accounts.host = ${host}
          AND accounts.account_id = ${accountId} AND machines.revoked IS NULL
      )
      ORDER BY created, id
    `
  })

  const ownerColumns = sql.literal("members.id, members.name")
  /** Whose machine it is, with its label, and whether neither was revoked. */
  const ownerOf = SqlSchema.findOneOption({
    Request: OwningMachine,
    Result: Schema.Struct({
      ...NamedMember.fields,
      label: Schema.NullOr(AgentName),
      revoked: Schema.NullOr(Timestamp)
    }),
    execute: (machine) =>
      machine === null
        ? sql`
            SELECT ${ownerColumns}, NULL AS label, members.revoked FROM local_member
            JOIN members ON members.id = local_member.member_id
          `
        : sql`
            SELECT ${ownerColumns}, machines.label,
                   COALESCE(machines.revoked, members.revoked) AS revoked
            FROM machines JOIN members ON members.id = machines.member_id
            WHERE machines.id = ${machine}
          `
  })

  return {
    /** The revision of the machine's last report, 0 before its first. */
    forgeReportRevision: (machine: OwningMachine) =>
      findForgeReport(machine).pipe(
        Effect.map(
          Option.match({
            onNone: () => 0,
            onSome: ({ revision }: { revision: number }) => revision
          })
        )
      ),
    keepForgeReport,
    forgetForgeAccounts,
    keepForgeAccount,
    membersOfAccount,
    ownerOf: (machine: OwningMachine) =>
      ownerOf(machine).pipe(
        Effect.map(
          Option.map(({ label, revoked, ...member }) => ({
            active: revoked === null,
            holder: { member, ...(label === null ? {} : { machine: label }) }
          }))
        )
      ),
    legacyRecord,
    members,
    localMember,
    saveMember,
    hasAnotherAdmin,
    machines,
    credential,
    createMachine,
    createInvitation,
    useInvitation,
    findMember: (id: MemberId) => findMember(id).pipe(Effect.map(Option.map(memberOf))),
    findMachine: (id: MachineId) => findMachine(id).pipe(Effect.map(Option.map(machineOf))),
    revokeMachines: (target: Parameters<typeof revokeMachines>[0]) =>
      revokeMachines(target).pipe(Effect.map((rows) => rows.map(machineOf))),
    findInvitation: (hash: string) =>
      findInvitation(hash).pipe(Effect.map(Option.map(invitationOf))),
    expireInvitations: (input: Parameters<typeof expireInvitations>[0]) =>
      expireInvitations(input).pipe(Effect.map((rows) => rows.map(invitationOf))),
    expireBootstrap: (now: number) =>
      bootstrapInvitations(now).pipe(Effect.map((rows) => rows.map(invitationOf)))
  }
}
