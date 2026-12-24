import type { CoordinatorMoveReason, TeamActionState } from "@kunkodo/client"
import { TeamAccessDenied, TeamRecordNotFound } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { ada, grace, gracesLaptop, invitations, machines, members } from "../test/teamFixtures.ts"
import { now } from "../test/fixtures.ts"
import {
  byteCount,
  coordinatorsMachine,
  importStillUnanswered,
  isOpen,
  moveProblem,
  ownedSession,
  ownerLine,
  teamActionName,
  type TeamNames,
  teamProblem,
  teamRecordShows,
  usesCode
} from "./team.ts"

const names: TeamNames = {
  member: (id) => members.find((member) => member.id === id),
  machine: (id) => machines.find((machine) => machine.id === id),
  invitation: (id) => invitations.find((invitation) => invitation.id === id)
}

const action = (fields: object) => fields as unknown as TeamActionState
const failed = (reason: object) =>
  teamProblem({
    method: "ChangeMemberRole",
    input: { memberId: grace.id, role: "admin", idempotencyKey: "2" },
    status: "failed",
    ...reason
  } as Extract<TeamActionState, { status: "failed" }>)
const refused = (reason: CoordinatorMoveReason, workflowName?: string) =>
  ({
    status: "refused",
    reason,
    ...(workflowName === undefined ? {} : { workflowName })
  }) as const

describe("whose a session is", () => {
  it("names the member and the machine, and the reader as you", () => {
    const hers = { member: "Grace", isYou: false, machine: "grace-macbook" }
    expect(ownerLine(hers)).toBe("Grace · grace-macbook")
    expect(ownedSession(hers)).toBe("Grace's session on grace-macbook")
    const mine = { member: "Ada", isYou: true, machine: coordinatorsMachine }
    expect(ownerLine(mine)).toBe("You · the Coordinator's own machine")
    expect(ownedSession(mine)).toBe("your session on the Coordinator's own machine")
  })

  it("names no one the team's record has not named", () => {
    expect(ownerLine({ isYou: false })).toBe("Someone on the team · another machine")
    expect(ownedSession({ isYou: false })).toBe("a session on another machine")
  })
})

it("rounds what was cut to a glance", () => {
  expect([1, 812, 1536, 12_400, 1_500_000].map(byteCount)).toEqual([
    "1 byte",
    "812 bytes",
    "1.5 KB",
    "12 KB",
    "1.4 MB"
  ])
})

it("takes an invitation as open until it is used or expires", () => {
  const [open] = invitations
  expect(isOpen(open!, now)).toBe(true)
  expect(isOpen(open!, open!.expires)).toBe(false)
  expect(isOpen({ ...open!, used: now }, now)).toBe(false)
})

describe("the team's changes", () => {
  const revoke = action({
    method: "RevokeMachine",
    input: { machineId: gracesLaptop.id, idempotencyKey: "1" },
    status: "sent-but-unconfirmed"
  })
  const role = action({
    method: "ChangeMemberRole",
    input: { memberId: grace.id, role: "admin", idempotencyKey: "2" },
    status: "sent-but-unconfirmed"
  })

  it("names each by the record it changes", () => {
    expect(teamActionName(revoke, names)).toBe("Revoke grace-macbook")
    expect(teamActionName(role, names)).toBe("Make Grace Hopper an admin")
    expect(teamActionName(action({ method: "Invite", input: {} }), names)).toBe(
      "Enrol another machine"
    )
  })

  it("sees when the record has what an unconfirmed one asked for", () => {
    expect(teamRecordShows(role, names, ada.id, now)).toBe(false)
    const promoted = { ...names, member: () => ({ ...grace, role: "admin" as const }) }
    expect(teamRecordShows(role, promoted, ada.id, now)).toBe(true)
    expect(teamRecordShows(revoke, names, ada.id, now)).toBe(false)
  })

  it("says why one failed", () => {
    expect(failed({ reason: "offline" })).toMatch(/^Not sent/)
    expect(
      failed({ reason: "refused", refusal: new TeamAccessDenied({ reason: "last_admin" }) })
    ).toMatch(/needs an admin/)
    expect(
      failed({ reason: "refused", refusal: new TeamRecordNotFound({ record: "machine" }) })
    ).toMatch(/machine was revoked already/)
  })
})

describe("moving to another Coordinator", () => {
  it("says nothing of a move that was done, and never calls an unconfirmed one failed", () => {
    expect(moveProblem("join", { status: "done", value: undefined })).toBeUndefined()
    for (const move of ["join", "import"] as const)
      expect(moveProblem(move, { status: "unconfirmed" })).toMatch(/not known whether/)
  })

  it("speaks of an enrolment only where there was one", () => {
    expect(moveProblem("join", refused("settings"))).toMatch(/code was used/)
    const leave = moveProblem("leave", refused("settings"))
    expect(leave).toMatch(/still uses the team's Coordinator/)
    expect(leave).not.toMatch(/code|revoke|enrol/)
    for (const move of ["import", "list", "leave"] as const)
      expect(moveProblem(move, refused("invalid_input"))).not.toMatch(/code|names|address/)
  })

  it("says what did not go out, and never that it is not known", () => {
    expect(moveProblem("join", refused("manager_unavailable"))).toMatch(/^Nothing was sent/)
    for (const reason of ["manager_unavailable", "unavailable"] as const) {
      expect(moveProblem("import", refused(reason))).toMatch(/^Nothing was imported/)
      // Asked again of one without an answer, that says nothing of the first.
      expect(importStillUnanswered(refused(reason))).toMatch(/still not known/)
    }
    expect(importStillUnanswered(refused("session_attached"))).toBeUndefined()
  })

  it("says which session stands in an import's way, and where", () => {
    expect(
      moveProblem("import", { ...refused("session_attached"), attachedTo: "Release train" })
    ).toMatch(/in “Release train” on the team's Coordinator. Detach it there/)
    expect(moveProblem("import", refused("session_not_on_machine"))).toMatch(/another machine/)
  })

  it("names the workflow a library refused", () => {
    expect(moveProblem("import", refused("workflow_name_taken", "Check release"))).toContain(
      "“Check release”"
    )
  })

  it("keeps a code only where it was never sent", () => {
    for (const reason of [
      "own_address",
      "invalid_address",
      "already_joined",
      "manager_unavailable"
    ] as const)
      expect(usesCode(refused(reason))).toBe(false)
    for (const reason of ["refused", "settings", "enrolled_running_service"] as const)
      expect(usesCode(refused(reason))).toBe(true)
    expect(usesCode({ status: "unconfirmed" })).toBe(true)
  })
})
