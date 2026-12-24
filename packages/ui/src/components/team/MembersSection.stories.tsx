import type { TeamActionState } from "@kunkodo/client"
import type { Invitation } from "@kunkodo/protocol"
import { TeamAccessDenied } from "@kunkodo/protocol"
import type { StoryContext } from "@storybook/react-vite"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import type { TeamNames } from "../../lib/team.ts"
import { teamAddress } from "../../test/fakeCoordinator.ts"
import { now } from "../../test/fixtures.ts"
import { held } from "../../test/held.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import {
  ada,
  adasDesk,
  adasLaptop,
  grace,
  gracesLaptop,
  invitations,
  machines,
  members
} from "../../test/teamFixtures.ts"
import type { InviteResult } from "./InviteForm.tsx"
import { MembersSection } from "./MembersSection.tsx"

const code = "q3Zt0vN8yX1mKf7LwR2uBg"
const barbara = invitations[0]!
const made = (invitation: Invitation, withCode = true): InviteResult => ({
  status: "confirmed",
  receipt: { invitation, cursor: 20, ...(withCode ? { code } : {}) }
})
const names: TeamNames = {
  member: (id) => members.find((member) => member.id === id),
  machine: (id) => machines.find((machine) => machine.id === id),
  invitation: (id) => invitations.find((invitation) => invitation.id === id)
}

const meta = preview.meta({
  component: MembersSection,
  decorators: [
    (Story) => (
      <div className="w-[640px]">
        <Story />
      </div>
    )
  ],
  args: {
    members,
    machines,
    invitations,
    names,
    self: { memberId: ada.id, role: "admin", machineId: adasDesk.id },
    machineId: adasDesk.id,
    address: teamAddress,
    now,
    actions: [],
    onInvite: fn(async () => made(barbara)),
    onAction: fn(),
    onRetry: fn(async () => undefined),
    onDismiss: fn(),
    onCopy: fn(async () => {})
  }
})

type Play = Pick<StoryContext, "canvas" | "userEvent">
const row = (canvas: Pick<Play["canvas"], "getByRole">, name: string) =>
  within(
    within(canvas.getByRole("list", { name: "Members" }))
      .getByText(name, { exact: true })
      .closest<HTMLElement>("[data-row]")!
  )

/** The team as an admin sees it: roles, machines, and codes not used yet. */
export const AsAdmin = meta.story({})

AsAdmin.test(
  "changes a role at once, and withdraws a code, each for its own record",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Make an admin: Grace Hopper" }))
    await expect(args.onAction).toHaveBeenLastCalledWith({
      method: "ChangeMemberRole",
      input: { memberId: grace.id, role: "admin", idempotencyKey: expect.any(String) }
    })
    await userEvent.click(
      canvas.getByRole("button", { name: "Withdraw the invitation for Barbara Liskov" })
    )
    await expect(args.onAction).toHaveBeenLastCalledWith({
      method: "WithdrawInvitation",
      input: { invitationId: barbara.id, idempotencyKey: expect.any(String) }
    })
  }
)

AsAdmin.test(
  "names the revoked apart, and marks the reader and their machine",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(row(canvas, "Ada Lovelace").getByText("You")).toBeVisible()
    await expect(row(canvas, "Ada Lovelace").getByText("This machine")).toBeVisible()
    await expect(canvas.queryByText("Edsger")).not.toBeVisible()
    await userEvent.click(canvas.getByText("Revoked (2)"))
    await expect(canvas.getByRole("list", { name: "Revoked" })).toHaveTextContent(
      /Edsger.*edsger-desk · machine of Edsger/
    )
  }
)

/** The same team to a member who is no admin: to read, and to enrol a machine of their own. */
export const AsMember = meta.story({
  args: {
    self: { memberId: grace.id, role: "member", machineId: gracesLaptop.id },
    machineId: gracesLaptop.id
  }
})

AsMember.test(
  "offers no change of another, and still a code for one's own machine",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.queryByRole("button", { name: /Revoke|Make a|Withdraw|Invite/ })).toBe(null)
    await userEvent.click(canvas.getByRole("button", { name: "Enrol another machine of yours" }))
    await expect(args.onInvite).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String)
    })
  }
)

/** A Coordinator of the engineer's own: one member, on the machine that runs it. */
export const OnlyYou = meta.story({
  args: {
    members: [ada],
    machines: [],
    invitations: [],
    self: { memberId: ada.id, role: "admin" },
    machineId: undefined,
    address: undefined
  }
})

/** Asking for a person's name, to invite them. */
export const Inviting = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Invite a person…" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Their name" }), "Barbara Liskov")
  }
})

/** The code, shown once, with the address to give with it and until when it works. */
export const CodeShown = meta.story({
  args: { invitations: [barbara] },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Invite a person…" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Their name" }), "Barbara Liskov")
    await userEvent.click(canvas.getByRole("button", { name: "Make a code" }))
    const panel = await canvas.findByRole("group", { name: "A code for Barbara Liskov" })
    panel.scrollIntoView({ block: "start" })
  }
})

CodeShown.test(
  "copies the address and the code, and Done forgets the code",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const panel = canvas.getByRole("group", { name: "A code for Barbara Liskov" })
    await expect(panel).toHaveFocus()
    await expect(args.onInvite).toHaveBeenCalledExactlyOnceWith({
      name: "Barbara Liskov",
      idempotencyKey: expect.any(String)
    })
    await userEvent.click(within(panel).getByRole("button", { name: "Copy the address" }))
    await expect(args.onCopy).toHaveBeenLastCalledWith(teamAddress)
    await userEvent.click(within(panel).getByRole("button", { name: "Copy the code" }))
    await expect(args.onCopy).toHaveBeenLastCalledWith(code)
    await userEvent.click(within(panel).getByRole("button", { name: "Done" }))
    await expect(canvas.queryByText(code)).toBeNull()
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "Invite a person…" })).toHaveFocus()
    )
  }
)

const used = { ...barbara, used: now, memberId: grace.id }

/** The code used meanwhile: the panel says so in its place. */
export const CodeUsed = meta.story({
  args: {
    invitations: [],
    names: { ...names, invitation: () => used },
    onInvite: fn(async () => made(barbara))
  },
  play: CodeShown.input.play!
})

/** The answer lost and asked for again: the invitation is there, its code is not. */
export const CodeLost = meta.story({
  args: { invitations: [barbara], onInvite: fn(async () => made(barbara, false)) },
  play: CodeShown.input.play!
})

const inviteHeld = held<unknown[], InviteResult>()
const inviting = {
  method: "Invite",
  input: { name: "Barbara Liskov", idempotencyKey: "invite" }
} as const

/** No reply to an invitation: it may have been made. */
export const InviteUnconfirmed = meta.story({
  args: {
    members: [ada],
    machines: [adasDesk],
    invitations: [],
    actions: [{ ...inviting, status: "sent-but-unconfirmed" }],
    onRetry: inviteHeld.fn
  }
})

InviteUnconfirmed.test(
  "Retry shows the code where its answer is the first to arrive",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledWith("invite")
    inviteHeld.resolve(made(barbara))
    await expect(await canvas.findByText(code)).toBeVisible()
  }
)

const oneTeammate = {
  members: [grace, ada],
  machines: [gracesLaptop, adasDesk, adasLaptop],
  invitations: []
}

/** Revoking a member, before it is done. */
export const RevokingMember = meta.story({
  args: oneTeammate,
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Revoke Grace Hopper" }))
    await canvas.findByRole("group", { name: "Revoke Grace Hopper" })
  }
})

RevokingMember.test(
  "revokes once it is confirmed, and Escape goes back to the button",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.keyboard("{Escape}")
    await waitFor(() =>
      expect(canvas.getByRole("button", { name: "Revoke Grace Hopper" })).toHaveFocus()
    )
    await expect(args.onAction).not.toHaveBeenCalled()
    await userEvent.click(canvas.getByRole("button", { name: "Revoke Grace Hopper" }))
    const question = within(canvas.getByRole("group", { name: "Revoke Grace Hopper" }))
    await userEvent.click(question.getByRole("button", { name: "Revoke Grace Hopper" }))
    await expect(args.onAction).toHaveBeenCalledExactlyOnceWith({
      method: "RevokeMember",
      input: { memberId: grace.id, idempotencyKey: expect.any(String) }
    })
  }
)

/** Revoking the machine the engineer is on, with what that means for them. */
export const RevokingThisMachine = meta.story({
  args: { ...oneTeammate, members: [ada] },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Revoke the machine ada-desk" }))
    await canvas.findByText(/This is the machine you are on/)
  }
})

RevokingThisMachine.test(
  "warns more of the last machine of the only admin, who can be neither demoted nor revoked",
  { ...noSnapshot, args: { machines: [adasDesk] } },
  async ({ canvas }) => {
    await expect(canvas.getByText(/nobody is left who can invite people/)).toBeVisible()
    await expect(canvas.queryByRole("button", { name: /Make a member/ })).toBeNull()
    await expect(canvas.queryByRole("button", { name: "Revoke Ada Lovelace" })).toBeNull()
  }
)

const change = (state: Record<string, unknown>) => ({ ...state }) as unknown as TeamActionState
const revokeLaptop = {
  method: "RevokeMachine",
  input: { machineId: gracesLaptop.id, idempotencyKey: "machine" }
}
const demoteSelf = {
  method: "ChangeMemberRole",
  input: { memberId: ada.id, role: "member", idempotencyKey: "role" }
}

/** Three changes, each with its own record: one on its way, one unconfirmed, one refused. */
export const Changing = meta.story({
  args: {
    ...oneTeammate,
    actions: [
      change({
        method: "ChangeMemberRole",
        input: { memberId: grace.id, role: "admin", idempotencyKey: "grace" },
        status: "sending"
      }),
      change({ ...revokeLaptop, status: "sent-but-unconfirmed" }),
      change({
        ...demoteSelf,
        status: "failed",
        reason: "refused",
        refusal: new TeamAccessDenied({ reason: "last_admin" })
      })
    ]
  }
})

Changing.test(
  "locks only what is on its way, and retries or dismisses each by its key",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(
      canvas.getByRole("button", { name: "Make an admin: Grace Hopper" })
    ).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByRole("button", { name: "Revoke Grace Hopper" })).toBeEnabled()
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledExactlyOnceWith("machine")
    const refused = within(canvas.getByRole("alert"))
    await expect(refused.queryByRole("button", { name: "Retry" })).toBeNull()
    await userEvent.click(refused.getByRole("button", { name: "Dismiss" }))
    await expect(args.onDismiss).toHaveBeenCalledExactlyOnceWith("role")
  }
)

/** An unconfirmed change that the team's record shows by now: nothing to send again. */
export const ChangeShownSince = meta.story({
  args: {
    members: [ada],
    machines: [adasDesk],
    invitations: [],
    actions: [change({ ...revokeLaptop, status: "sent-but-unconfirmed" })],
    names: { ...names, machine: () => ({ ...gracesLaptop, revoked: now }) }
  }
})

ChangeShownSince.test("offers no Retry", noSnapshot, async ({ canvas }) => {
  await expect(canvas.getByText(/the team's record has it now/)).toBeVisible()
  await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
})

/** The Coordinator away: the team as last read, and nothing to change. */
export const Unavailable = meta.story({
  args: {
    unavailable: `The team's Workstream Coordinator at ${teamAddress} is unavailable. Workstreams show what was last read, and cannot be changed until it is back; sessions still work.`
  }
})

Unavailable.test("changes nothing meanwhile", noSnapshot, async ({ canvas }) => {
  for (const name of ["Invite a person…", "Revoke Grace Hopper", "Make an admin: Grace Hopper"])
    await expect(canvas.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true")
})

/** Before the team's record is read. */
export const Loading = meta.story({
  args: {
    members: [],
    machines: [],
    invitations: [],
    self: undefined,
    unavailable: "Waiting for the Workstream Coordinator's record to catch up."
  }
})
