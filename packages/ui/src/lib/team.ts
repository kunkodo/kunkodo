import type {
  CoordinatorMoveOutcome,
  CoordinatorMoveReason,
  TeamActionState
} from "@kunkodo/client"
import type { Invitation, Machine, Member } from "@kunkodo/protocol"

/** Whose a session on another machine is, as the Coordinator has it. */
export interface SessionOwner {
  /** The member's name now; absent while the team's record has not named them. */
  readonly member?: string | undefined
  readonly isYou: boolean
  /** The machine's label; absent while the team's record has not named it. */
  readonly machine?: string | undefined
}

/** The Coordinator's own machine: sessions there name no enrolled one. */
export const coordinatorsMachine = "the Coordinator's own machine"

const machineOf = ({ machine }: SessionOwner) => machine ?? "another machine"

/** Who owns the session and where it is: "Grace · Grace's laptop". */
export const ownerLine = (owner: SessionOwner): string =>
  `${owner.isYou ? "You" : (owner.member ?? "Someone on the team")} · ${machineOf(owner)}`

/** The session by its owner, where its title is not known: "Grace's session on her-laptop". */
export const ownedSession = (owner: SessionOwner): string =>
  `${
    owner.isYou
      ? "your session"
      : owner.member === undefined
        ? "a session"
        : `${owner.member}'s session`
  } on ${machineOf(owner)}`

/** A sentence's or a heading's first letter. */
export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const units = ["bytes", "KB", "MB", "GB"] as const

/** How much was left out: "812 bytes", "12 KB", "1.4 MB". */
export const byteCount = (bytes: number): string => {
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  if (bytes === 1) return "1 byte"
  return `${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Whether an invitation can still be used. A withdrawn one has expired. */
export const isOpen = (invitation: Pick<Invitation, "used" | "expires">, now: number): boolean =>
  invitation.used === undefined && invitation.expires > now

/** What names the records a team action is about. */
export interface TeamNames {
  readonly member: (id: string) => Pick<Member, "name" | "role" | "revoked"> | undefined
  readonly machine: (id: string) => Pick<Machine, "label" | "revoked"> | undefined
  readonly invitation: (
    id: string
  ) => Pick<Invitation, "name" | "memberId" | "used" | "expires"> | undefined
}

/** What a team action does, by the names its records have now. */
export const teamActionName = (action: TeamActionState, names: TeamNames): string => {
  switch (action.method) {
    case "Invite":
      return action.input.name === undefined
        ? "Enrol another machine"
        : `Invite ${action.input.name}`
    case "WithdrawInvitation": {
      const name = names.invitation(action.input.invitationId)?.name
      return name === undefined ? "Withdraw an invitation" : `Withdraw the invitation for ${name}`
    }
    case "ChangeMemberRole": {
      const name = names.member(action.input.memberId)?.name ?? "a member"
      return `Make ${name} ${action.input.role === "admin" ? "an admin" : "a member"}`
    }
    case "RevokeMachine":
      return `Revoke ${names.machine(action.input.machineId)?.label ?? "a machine"}`
    case "RevokeMember":
      return `Revoke ${names.member(action.input.memberId)?.name ?? "a member"}`
    case "RenameSelf":
      return `Change your name to ${action.input.name}`
  }
}

/**
 * Whether the team's record already has what an unconfirmed action asked for,
 * by whoever's hand. An invitation cannot be told from another one like it.
 */
export const teamRecordShows = (
  action: TeamActionState,
  names: TeamNames,
  self: string | undefined,
  now: number
): boolean => {
  switch (action.method) {
    case "Invite":
      return false
    case "WithdrawInvitation": {
      const invitation = names.invitation(action.input.invitationId)
      return invitation !== undefined && !isOpen(invitation, now)
    }
    case "ChangeMemberRole":
      return names.member(action.input.memberId)?.role === action.input.role
    case "RevokeMachine":
      return names.machine(action.input.machineId)?.revoked !== undefined
    case "RevokeMember":
      return names.member(action.input.memberId)?.revoked !== undefined
    case "RenameSelf":
      return self !== undefined && names.member(self)?.name === action.input.name
  }
}

export const isTeamActionUnderWay = (action: TeamActionState | undefined): boolean =>
  action?.status === "sending" || action?.status === "confirming"

/** Why a team action failed, in words. */
export const teamProblem = (action: Extract<TeamActionState, { status: "failed" }>): string => {
  switch (action.reason) {
    case "offline":
      return "Not sent: Kunkodo is not connected to the Workstream Coordinator."
    case "invalid":
      return "Not sent: a name is one line of at most 200 characters."
    case "superseded":
      return "Not sent: a later change took its place."
    case "refused": {
      const { refusal } = action
      switch (refusal._tag) {
        case "TeamAccessDenied":
          return accessDenied[refusal.reason]
        case "TeamRecordNotFound":
          return {
            member: "The Workstream Coordinator refused it: that member was revoked already.",
            machine: "The Workstream Coordinator refused it: that machine was revoked already.",
            invitation:
              "The Workstream Coordinator refused it: that invitation was used, withdrawn or has expired."
          }[refusal.record]
        case "IdempotencyKeyReused":
          return "The Workstream Coordinator refused it: its key was used for another change."
      }
    }
  }
}

/** Why a change waits for someone else. */
export const onlyAdmins = "Only an admin can do that, and you are not one now."
export const needsAnAdmin = "The team needs an admin. Make someone else one first."

const accessDenied = {
  member_required:
    "The Workstream Coordinator refused it: this machine is not an active member's any more.",
  admin_required: "The Workstream Coordinator refused it: only an admin can do that.",
  local_required:
    "The Workstream Coordinator refused it: only the machine that runs it can do that.",
  last_admin: needsAnAdmin
} as const

/** What the engineer asked of the desktop's main process (`CoordinatorMoveHost`). */
export type CoordinatorMove = "join" | "leave" | "list" | "import"

const newCode = "The code was used. Ask for a new one, and have an admin revoke"

const refusals: Record<CoordinatorMoveReason, string> = {
  refused:
    "The Coordinator refused the code. A code works once, for 24 hours. Check it, or ask for a new one.",
  settings: `The Coordinator enrolled this machine, but its settings could not be saved here, so nothing changed. ${newCode} the machine this attempt left behind.`,
  running_service:
    "Nothing changed: the Agent Manager or this machine's Coordinator did not stop. See what the app says of them, then try again.",
  enrolled_running_service: `The Coordinator enrolled this machine, but the Agent Manager or this machine's own Coordinator did not stop, so nothing changed here. ${newCode} the machine this attempt left behind.`,
  already_joined:
    "This machine already uses a team's Coordinator. Leave it before joining another.",
  not_joined:
    "This machine has not joined a team's Coordinator, so there is nothing to import into.",
  selection_changed:
    "The Coordinator this machine uses changed meanwhile. Check which one it is above, then try again.",
  own_address: "That is the address of this machine's own Coordinator. Give the team's.",
  invalid_address:
    "That is not an address Kunkodo connects to. Give an https address with no path, such as https://team.example.",
  invalid_input: "Not sent: check the address, the code and the names.",
  workstream_not_found: "This machine's own Coordinator no longer has the workstream.",
  unavailable: "This machine's own Coordinator could not be read. Try again.",
  manager_unavailable:
    "Nothing was sent: the Agent Manager did not answer, and the team's Coordinator needs its name. The code was not used. See what the app says of the Agent Manager, then try again.",
  ...accessDenied,
  source_changed: "The workstream changed while it was being copied. Import it again.",
  workstream_exists:
    "The team's Coordinator already has this workstream. Nothing was changed there.",
  workflow_name_taken:
    "The team's library already has another workflow by the name of one it uses.",
  workflow_version_conflict:
    "The team's library has other content for the version of a workflow it uses.",
  record_conflict:
    "The team's Coordinator already has one of its entries in another workstream. Nothing was imported.",
  session_attached:
    "One of its sessions is in another workstream on the team's Coordinator. Detach it there, then import this again. Nothing was imported.",
  session_not_on_machine:
    "One of its sessions belongs to another machine on the team's Coordinator, so this one cannot import it. Nothing was imported.",
  invalid_page: "The team's Coordinator could not take the copy. Nothing was imported.",
  incomplete_transfer: "The copy did not arrive whole, so nothing was imported. Import it again."
}

/** Refusals that mean something else of this move than of joining. */
const refusalsOf: Record<CoordinatorMove, Partial<typeof refusals>> = {
  join: {},
  leave: {
    settings:
      "Nothing changed: this machine's settings could not be saved, so it still uses the team's Coordinator. Try again.",
    invalid_input: "Nothing changed: Kunkodo could not ask for it. Try again."
  },
  list: { invalid_input: refusals.unavailable },
  import: {
    manager_unavailable:
      "Nothing was imported: the Agent Manager did not answer, and it knows which workflows the workstream has enabled. See what the app says of the Agent Manager, then import it again.",
    unavailable:
      "Nothing was imported: this machine's own Coordinator or the team's could not be reached, or stopped answering. Try again.",
    settings: "Nothing was imported: this machine's settings could not be read. Try again.",
    invalid_input:
      "Nothing was imported: Kunkodo could not ask for this workstream. Read this machine's workstreams again, then import it."
  }
}

const unconfirmed: Record<CoordinatorMove, string> = {
  join: "No answer came that Kunkodo could read, so it is not known whether this machine was enrolled. Take the code as used: ask for a new one, and have an admin revoke any machine this attempt left behind.",
  leave:
    "Kunkodo could not confirm that this machine left. If the team's Coordinator is still the one above, leave again.",
  list: refusals.unavailable,
  import:
    "No answer came, so it is not known whether it was imported. Retry sends the same import, which is never made twice."
}

/** What a move that was not done says, or `undefined` for one that was. */
export const moveProblem = (
  move: CoordinatorMove,
  outcome: CoordinatorMoveOutcome<unknown>
): string | undefined => {
  switch (outcome.status) {
    case "done":
      return undefined
    case "unconfirmed":
      return unconfirmed[move]
    case "refused": {
      const { reason, workflowName, attachedTo } = outcome
      if (workflowName !== undefined && reason === "workflow_name_taken")
        return `The team's library already has another workflow named “${workflowName}”. Nothing was imported.`
      if (workflowName !== undefined && reason === "workflow_version_conflict")
        return `The team's library has other content for that version of “${workflowName}”. Nothing was imported.`
      if (attachedTo !== undefined && reason === "session_attached")
        return `One of its sessions is in “${attachedTo}” on the team's Coordinator. Detach it there, then import this again. Nothing was imported.`
      return refusalsOf[move][reason] ?? refusals[reason]
    }
  }
}

/**
 * What asking again about an import without an answer says when the question
 * did not get through, or `undefined` when it did. That this attempt imported
 * nothing says nothing of the one before.
 */
export const importStillUnanswered = (
  outcome: CoordinatorMoveOutcome<unknown>
): string | undefined =>
  outcome.status === "refused" &&
  (outcome.reason === "manager_unavailable" || outcome.reason === "unavailable")
    ? `${
        outcome.reason === "manager_unavailable"
          ? "The Agent Manager did not answer"
          : "This machine's own Coordinator or the team's could not be reached, or stopped answering"
      }, so it is still not known whether it was imported. Retry sends the same import, which is never made twice.`
    : undefined

/** Whether a join that ended so has used its code up, so that the form drops it. */
export const usesCode = (outcome: CoordinatorMoveOutcome<unknown>): boolean =>
  outcome.status !== "refused" ||
  outcome.reason === "refused" ||
  outcome.reason === "settings" ||
  outcome.reason === "enrolled_running_service"
