import type { TeamActionState } from "@kunkodo/client"
import type { Invitation } from "@kunkodo/protocol"
import { TeamAccessDenied } from "@kunkodo/protocol"
import type { StoryContext } from "@storybook/react-vite"
import type { ComponentProps } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { useStore } from "../../AppContext.tsx"
import type { TeamNames } from "../../lib/team.ts"
import { settable } from "../../test/fakeClient.ts"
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

/** The code withdrawn meanwhile, before its time. */
export const CodeWithdrawn = meta.story({
  args: {
    invitations: [],
    names: { ...names, invitation: () => ({ ...barbara, expires: now }) }
  },
  play: CodeShown.input.play!
})

/** The code past its time. */
export const CodeExpired = meta.story({
  args: { invitations: [], now: barbara.expires },
  play: CodeShown.input.play!
})

/** The clipboard refused the code: it is still there to copy by hand. */
export const CodeNotCopied = meta.story({
  args: {
    invitations: [barbara],
    onCopy: fn(async () => {
      throw new Error("The clipboard is not available.")
    })
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Invite a person…" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Their name" }), "Barbara Liskov")
    await userEvent.click(canvas.getByRole("button", { name: "Make a code" }))
    await userEvent.click(await canvas.findByRole("button", { name: "Copy the code" }))
    await canvas.findByText("Could not copy it.")
  }
})

type SectionProps = ComponentProps<typeof MembersSection>
/** What a story changes about the section after it has rendered. */
const later = settable<Partial<SectionProps>>({})
function SectionThatChanges(props: SectionProps) {
  return <MembersSection {...props} {...useStore(later.store)} />
}
const changesLater = {
  beforeEach: () => later.set({}),
  render: (args: SectionProps) => <SectionThatChanges {...args} />
}

CodeShown.test(
  "never shows a code again once it was seen used, whatever the record says later",
  { ...noSnapshot, ...changesLater },
  async ({ canvas }) => {
    await expect(canvas.getByText(code)).toBeVisible()
    later.set({ names: { ...names, invitation: () => ({ ...barbara, used: now }) } })
    await canvas.findByText(/It was used/)
    // The record is read anew, and does not have the invitation yet.
    later.set({ names: { ...names, invitation: () => undefined } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await expect(canvas.queryByText(code)).toBeNull()
    await expect(canvas.getByText(/It was used/)).toBeVisible()
  }
)

CodeShown.test(
  "never shows a code again once it was seen expired, though the clock goes back",
  { ...noSnapshot, ...changesLater },
  async ({ canvas }) => {
    later.set({ now: barbara.expires })
    await canvas.findByText(/It has expired/)
    later.set({ now })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await expect(canvas.queryByText(code)).toBeNull()
  }
)

/** The answer lost and asked for again: the invitation is there, its code is not. */
export const CodeLost = meta.story({
  args: { invitations: [barbara], onInvite: fn(async () => made(barbara, false)) },
  play: CodeShown.input.play!
})

CodeLost.test(
  "says no more to withdraw it once it was withdrawn",
  { ...noSnapshot, ...changesLater },
  async ({ canvas }) => {
    await expect(canvas.getByText(/An admin can withdraw this one, below/)).toBeVisible()
    later.set({
      invitations: [],
      names: { ...names, invitation: () => ({ ...barbara, expires: now }) }
    })
    await expect(await canvas.findByText(/^It was withdrawn/)).toBeVisible()
    await expect(canvas.queryByText(/An admin can withdraw this one, below/)).toBeNull()
  }
)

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

const secondCode = "Yx7Qm2Lr9TbVc4NwZ8kPda"
const second: Invitation = { ...barbara, id: invitations[1]!.id, name: "Frances Allen" }
const asked = (key: string, name: string) => ({
  method: "Invite" as const,
  input: { name, idempotencyKey: key },
  status: "sent-but-unconfirmed" as const
})
InviteUnconfirmed.test(
  "leaves the keyboard where the engineer went while an answer was late",
  {
    ...noSnapshot,
    args: { actions: [asked("first", "Barbara Liskov"), asked("second", "Frances Allen")] }
  },
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getAllByRole("button", { name: "Retry" })[0]!)
    const elsewhere = canvas.getAllByRole("button", { name: "Dismiss" })[1]!
    elsewhere.focus()
    inviteHeld.resolve(made(barbara))
    await canvas.findByText(code)
    await expect(elsewhere).toHaveFocus()
  }
)

/** The answers to each Retry, by its key: a story gives them in the order it likes. */
const answers = new Map<string, PromiseWithResolvers<InviteResult>>()

/**
 * Two invitations asked for again at once, the later one answered first: each
 * code has its own panel, and the late answer takes nothing from the other.
 */
export const TwoCodes = meta.story({
  args: {
    members: [ada],
    machines: [adasDesk],
    invitations: [],
    actions: [asked("first", "Barbara Liskov"), asked("second", "Frances Allen")],
    onRetry: fn((key: string) => {
      const answer = Promise.withResolvers<InviteResult>()
      answers.set(key, answer)
      return answer.promise
    })
  },
  async play({ canvas, userEvent }) {
    for (const retry of canvas.getAllByRole("button", { name: "Retry" }))
      await userEvent.click(retry)
    answers.get("second")!.resolve({
      status: "confirmed",
      receipt: { invitation: second, cursor: 21, code: secondCode }
    })
    await canvas.findByText(secondCode)
    answers.get("first")!.resolve(made(barbara))
    await canvas.findByText(code)
    // Both panels in a small window's snapshot.
    canvas
      .getByRole("group", { name: "A code for Frances Allen" })
      .scrollIntoView({ block: "start" })
  }
})

TwoCodes.test(
  "keeps each code until its own Done",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const panel = (name: string) => canvas.getByRole("group", { name: `A code for ${name}` })
    await expect(within(panel("Frances Allen")).getByText(secondCode)).toBeVisible()
    await userEvent.click(within(panel("Barbara Liskov")).getByRole("button", { name: "Done" }))
    await expect(args.onDismiss).toHaveBeenCalledExactlyOnceWith("first")
    await expect(canvas.queryByText(code)).toBeNull()
    await expect(canvas.getByText(secondCode)).toBeVisible()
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

/** Revoking the only admin's last machine: nobody would be left to manage the team. */
export const RevokingTheLastMachine = meta.story({
  args: { ...oneTeammate, members: [ada], machines: [adasDesk] },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Revoke the machine ada-desk" }))
    await canvas.findByText(/nobody is left who can invite people/)
  }
})

RevokingTheLastMachine.test(
  "offers neither demoting nor revoking the only admin",
  noSnapshot,
  async ({ canvas }) => {
    await expect(canvas.queryByRole("button", { name: /Make a member/ })).toBeNull()
    await expect(canvas.queryByRole("button", { name: "Revoke Ada Lovelace" })).toBeNull()
  }
)

const admins = { ...oneTeammate, members: [{ ...grace, role: "admin" as const }, ada] }

/** An admin about to give up their own role, which they cannot take back alone. */
export const GivingUpAdmin = meta.story({
  args: admins,
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Make a member: Ada Lovelace" }))
    await canvas.findByText(/You stop being an admin/)
  }
})

GivingUpAdmin.test(
  "asks no more once they are the only admin, nor again when they are not",
  { ...noSnapshot, ...changesLater },
  async ({ canvas, args }) => {
    later.set({ members: oneTeammate.members })
    await waitFor(() => expect(canvas.queryByText(/You stop being an admin/)).toBeNull())
    later.set({ members: admins.members })
    await canvas.findByRole("button", { name: "Make a member: Ada Lovelace" })
    await expect(canvas.queryByText(/You stop being an admin/)).toBeNull()
    await expect(args.onAction).not.toHaveBeenCalled()
  }
)

/** The Coordinator gone while a question was open: it stays, and cannot be answered yet. */
export const RevokingWhileUnavailable = meta.story({
  ...changesLater,
  args: oneTeammate,
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Revoke Grace Hopper" }))
    await canvas.findByRole("group", { name: "Revoke Grace Hopper" })
    later.set({ unavailable: "The team's Workstream Coordinator is unavailable." })
    await canvas.findByText(/^As last read/)
  }
})

RevokingWhileUnavailable.test(
  "revokes nobody until it is back",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const question = within(canvas.getByRole("group", { name: "Revoke Grace Hopper" }))
    const confirm = question.getByRole("button", { name: "Revoke Grace Hopper" })
    await userEvent.click(confirm)
    await expect(args.onAction).not.toHaveBeenCalled()
    later.set({})
    await userEvent.click(confirm)
    await expect(args.onAction).toHaveBeenCalledOnce()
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

const revokeDesk = {
  method: "RevokeMachine",
  input: { machineId: adasDesk.id, idempotencyKey: "desk" }
}

/**
 * Retrying the revocation of this machine, which was one of two when it was
 * sent and is the only admin's last now: asked again, with what it does now.
 */
export const RetryingTheLastMachine = meta.story({
  ...changesLater,
  args: {
    members: [ada],
    machines: [adasDesk, adasLaptop],
    invitations: [],
    actions: [change({ ...revokeDesk, status: "sent-but-unconfirmed" })]
  },
  async play({ canvas, userEvent }) {
    later.set({ machines: [adasDesk] })
    await waitFor(() => expect(canvas.queryByText("ada-travel")).toBeNull())
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await canvas.findByText(/nobody is left who can invite people/)
  }
})

RetryingTheLastMachine.test(
  "sends the same revocation only once that is confirmed",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(args.onRetry).not.toHaveBeenCalled()
    await userEvent.click(canvas.getByRole("button", { name: "Keep unchanged" }))
    await expect(args.onRetry).not.toHaveBeenCalled()
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await userEvent.click(canvas.getByRole("button", { name: "Revoke ada-desk" }))
    await expect(args.onRetry).toHaveBeenCalledExactlyOnceWith("desk")
    await expect(args.onAction).not.toHaveBeenCalled()
  }
)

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

/** Changes left unconfirmed by an admin who is one no longer: to read and dismiss, not to retry. */
export const NoLongerAnAdmin = meta.story({
  args: {
    ...admins,
    members: [grace, { ...ada, role: "member" }],
    self: { memberId: ada.id, role: "member", machineId: adasDesk.id },
    actions: [
      change({ ...revokeLaptop, status: "sent-but-unconfirmed" }),
      { ...inviting, status: "sent-but-unconfirmed" }
    ]
  }
})

NoLongerAnAdmin.test("offers only Dismiss", noSnapshot, async ({ canvas, args, userEvent }) => {
  await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
  await expect(canvas.getByText(/^Revoke grace-macbook: Kunkodo could not/)).toBeVisible()
  for (const dismiss of canvas.getAllByRole("button", { name: "Dismiss" }))
    await userEvent.click(dismiss)
  await expect(args.onDismiss).toHaveBeenCalledWith("machine")
  await expect(args.onDismiss).toHaveBeenCalledWith("invite")
})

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
