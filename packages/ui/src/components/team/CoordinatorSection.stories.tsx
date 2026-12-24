import type { CoordinatorMoveOutcome, TeamActionState } from "@kunkodo/client"
import type { StoryContext } from "@storybook/react-vite"
import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import type { TeamNames } from "../../lib/team.ts"
import { teamAddress } from "../../test/fakeCoordinator.ts"
import { held } from "../../test/held.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { ada } from "../../test/teamFixtures.ts"
import { CoordinatorSection } from "./CoordinatorSection.tsx"

const names: TeamNames = {
  member: (id) => (id === ada.id ? ada : undefined),
  machine: () => undefined,
  invitation: () => undefined
}
const done = async (): Promise<CoordinatorMoveOutcome<void>> => ({
  status: "done",
  value: undefined
})
const code = "q3Zt0vN8yX1mKf7LwR2uBg"

const meta = preview.meta({
  component: CoordinatorSection,
  decorators: [
    (Story) => (
      <div className="w-[640px]">
        <Story />
      </div>
    )
  ],
  args: {
    address: "http://127.0.0.1:7430",
    joined: false,
    connection: { status: "live" },
    self: { id: ada.id, name: ada.name },
    names,
    onRename: fn(),
    onRetry: fn(),
    onDismiss: fn(),
    move: { onJoin: fn(done), onLeave: fn(done) },
    working: 0
  }
})

type Play = Pick<StoryContext, "canvas" | "userEvent">
type Canvas = Pick<Play["canvas"], "getByRole" | "findByRole">

const openJoin = async (canvas: Canvas, userEvent: Play["userEvent"]) => {
  await userEvent.click(canvas.getByRole("button", { name: "Join a team Coordinator…" }))
  await canvas.findByRole("form", { name: "Join a team Coordinator" })
}
const fillJoin = async (canvas: Canvas, userEvent: Play["userEvent"]) => {
  await openJoin(canvas, userEvent)
  await userEvent.type(canvas.getByRole("textbox", { name: "Address" }), teamAddress)
  await userEvent.type(canvas.getByRole("textbox", { name: "Code" }), code)
}

/** A machine on its own Coordinator: the engineer's name, and joining a team. */
export const OwnCoordinator = meta.story({})

OwnCoordinator.test(
  "saves the name typed, and only a changed one",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const save = canvas.getByRole("button", { name: "Save" })
    await expect(save).toHaveAttribute("aria-disabled", "true")
    const field = canvas.getByRole("textbox", { name: "Your name" })
    await userEvent.clear(field)
    await userEvent.type(field, "Ada King")
    await expect(canvas.getByText("Not saved yet.")).toBeVisible()
    await userEvent.click(save)
    await expect(args.onRename).toHaveBeenCalledExactlyOnceWith("Ada King")
  }
)

OwnCoordinator.test(
  "says nothing of joining where the host cannot",
  { ...noSnapshot, args: { move: undefined } },
  async ({ canvas }) => {
    await expect(canvas.queryByRole("button", { name: "Join a team Coordinator…" })).toBeNull()
  }
)

/** The form to join: the address, the code, and two names that can be left out. */
export const Joining = meta.story({
  args: { working: 2 },
  async play({ canvas, userEvent }) {
    await openJoin(canvas, userEvent)
  }
})

Joining.test(
  "sends the address as an origin, and only the names given",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    // The keyboard is in the form.
    await expect(canvas.getByRole("textbox", { name: "Address" })).toHaveFocus()
    await expect(canvas.getByText(/cuts off the turn of 2 sessions/)).toBeVisible()
    await userEvent.type(canvas.getByRole("textbox", { name: "Address" }), ` ${teamAddress}/`)
    await userEvent.type(canvas.getByRole("textbox", { name: "Code" }), ` ${code} `)
    await userEvent.type(canvas.getByRole("textbox", { name: /This machine's name/ }), "ada-desk")
    await userEvent.click(canvas.getByRole("button", { name: "Join" }))
    await expect(args.move!.onJoin).toHaveBeenCalledExactlyOnceWith({
      url: teamAddress,
      code,
      label: "ada-desk"
    })
  }
)

/** An address Kunkodo would not connect to, and a code cut short: nothing is sent. */
export const JoinProblems = meta.story({
  async play({ canvas, userEvent }) {
    await openJoin(canvas, userEvent)
    await userEvent.type(canvas.getByRole("textbox", { name: "Address" }), "http://team.example")
    await userEvent.type(canvas.getByRole("textbox", { name: "Code" }), "q3Zt0vN8")
    await userEvent.click(canvas.getByRole("button", { name: "Join" }))
    await canvas.findByText(/Paste the whole code/)
  }
})

JoinProblems.test(
  "sends nothing, and goes to the first field to put right",
  noSnapshot,
  async ({ canvas, args }) => {
    await expect(args.move!.onJoin).not.toHaveBeenCalled()
    const address = canvas.getByRole("textbox", { name: "Address" })
    await expect(address).toHaveFocus()
    await expect(address).toHaveAccessibleDescription(/https address with no path/)
  }
)

const joining = held<unknown[], CoordinatorMoveOutcome<void>>()

/** The code sent, and no answer yet: the form is locked. */
export const JoinUnderWay = meta.story({
  args: { move: { onJoin: joining.fn, onLeave: fn(done) } },
  async play({ canvas, userEvent }) {
    await fillJoin(canvas, userEvent)
    await userEvent.click(canvas.getByRole("button", { name: "Join" }))
    await canvas.findByRole("button", { name: "Joining…" })
  }
})

JoinUnderWay.test(
  "a refused code is dropped, and the address stays for the next one",
  noSnapshot,
  async ({ canvas }) => {
    joining.resolve({ status: "refused", reason: "refused" })
    await expect(await canvas.findByRole("alert")).toHaveTextContent(/refused the code/)
    await expect(canvas.getByRole("textbox", { name: "Code" })).toHaveValue("")
    await expect(canvas.getByRole("textbox", { name: "Address" })).toHaveValue(teamAddress)
    await expect(canvas.getByRole("button", { name: "Join" })).toBeEnabled()
  }
)

JoinUnderWay.test(
  "a code that was never sent stays in the form",
  noSnapshot,
  async ({ canvas }) => {
    joining.resolve({ status: "refused", reason: "own_address" })
    await expect(await canvas.findByRole("alert")).toHaveTextContent(/this machine's own/)
    await expect(canvas.getByRole("textbox", { name: "Code" })).toHaveValue(code)
  }
)

JoinUnderWay.test(
  "a call that broke off is not known to have failed",
  noSnapshot,
  async ({ canvas }) => {
    joining.reject(new Error("The page's channel closed."))
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      /not known whether this machine was enrolled/
    )
  }
)

const joinEnding = (outcome: CoordinatorMoveOutcome<void>) => ({
  args: { move: { onJoin: fn(async () => outcome), onLeave: fn(done) } },
  async play({ canvas, userEvent }: Play) {
    await fillJoin(canvas, userEvent)
    await userEvent.click(canvas.getByRole("button", { name: "Join" }))
    await canvas.findByRole("alert")
  }
})

/** The code unknown, used or expired: the Coordinator says only that it refuses it. */
export const JoinRefused = meta.story(joinEnding({ status: "refused", reason: "refused" }))

/** The Agent Manager did not answer, so the code never went out: it stays in the form. */
export const JoinNotSent = meta.story(
  joinEnding({ status: "refused", reason: "manager_unavailable" })
)

JoinNotSent.test("keeps the code to try again with", noSnapshot, async ({ canvas }) => {
  await expect(canvas.getByRole("alert")).toHaveTextContent(/^Nothing was sent/)
  await expect(canvas.getByRole("textbox", { name: "Code" })).toHaveValue(code)
})

/** No answer to the code: it may have enrolled this machine, so it counts as used. */
export const JoinUnconfirmed = meta.story(joinEnding({ status: "unconfirmed" }))

/** Enrolled, and a service here would not stop: the code is used and a machine left over. */
export const JoinLeftAMachine = meta.story(
  joinEnding({ status: "refused", reason: "enrolled_running_service" })
)

/** On the team's Coordinator, at its address. */
export const JoinedATeam = meta.story({ args: { address: teamAddress, joined: true } })

/** Leaving, before it is done: what stays, and what coming back takes. */
export const Leaving = meta.story({
  args: { address: teamAddress, joined: true, working: 1 },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Leave the team…" }))
    await canvas.findByRole("group", { name: "Leave the team" })
  }
})

Leaving.test(
  "leaves only once it is confirmed, and Stay changes nothing",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Stay" }))
    await expect(args.move!.onLeave).not.toHaveBeenCalled()
    await userEvent.click(canvas.getByRole("button", { name: "Leave the team…" }))
    await userEvent.click(canvas.getByRole("button", { name: "Leave the team" }))
    await expect(args.move!.onLeave).toHaveBeenCalledOnce()
    await expect(await canvas.findByText(/^Done\. Loading/)).toBeVisible()
  }
)

/** The Agent Manager would not stop, so the machine is still in the team. */
export const LeaveRefused = meta.story({
  args: {
    address: teamAddress,
    joined: true,
    move: {
      onJoin: fn(done),
      onLeave: fn(async () => ({ status: "refused", reason: "running_service" }) as const)
    }
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Leave the team…" }))
    await userEvent.click(canvas.getByRole("button", { name: "Leave the team" }))
    await canvas.findByRole("alert")
  }
})

/** Revoked by an admin: said so, and leaving is the way on. */
export const Revoked = meta.story({
  args: {
    address: teamAddress,
    joined: true,
    connection: { status: "revoked" },
    unavailable: "The team's Workstream Coordinator revoked this machine."
  }
})

type Rename = Extract<TeamActionState, { method: "RenameSelf" }>
const rename = (state: Record<string, unknown>) =>
  ({
    method: "RenameSelf",
    input: { name: "Ada King", idempotencyKey: "rename" },
    ...state
  }) as Rename
const typeName = async ({ canvas, userEvent }: Play) => {
  const field = canvas.getByRole("textbox", { name: "Your name" })
  await userEvent.clear(field)
  await userEvent.type(field, "Ada King")
}

/** A new name being saved. */
export const NameSaving = meta.story({
  args: { rename: rename({ status: "sending" }) },
  play: typeName
})

/** No reply to a new name: it may have been saved, and Retry sends the same one. */
export const NameUnconfirmed = meta.story({
  args: { rename: rename({ status: "sent-but-unconfirmed" }) },
  play: typeName
})

NameUnconfirmed.test(
  "Retry sends the change that was sent, and Save waits for another name",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledWith("rename")
    await userEvent.type(canvas.getByRole("textbox", { name: "Your name" }), "-Noel")
    await expect(canvas.getByRole("button", { name: "Save" })).toBeEnabled()
  }
)
