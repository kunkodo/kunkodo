import { WorkstreamActionFailed } from "@kunkodo/client"
import { StoreError } from "@kunkodo/protocol"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { sessionId } from "../../test/fixtures.ts"
import { useStore } from "../../AppContext.tsx"
import { settable } from "../../test/fakeClient.ts"
import { held } from "../../test/held.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { loadRouter, withRouter } from "../../test/withRouter.tsx"
import { coreWorkstream, workstreams } from "../../test/workstreamFixtures.ts"
import {
  type MembershipInput,
  SessionWorkstream,
  type SessionWorkstreamProps
} from "./SessionWorkstream.tsx"
import { findOption } from "../../test/options.ts"

const confirmed = async () => ({ cursor: 1, confirmation: "confirmed" })

const meta = preview.meta({
  component: SessionWorkstream,
  loaders: [loadRouter],
  decorators: [
    (Story) => (
      <div className="w-[640px] border">
        <Story />
      </div>
    ),
    withRouter
  ],
  args: {
    sessionId: sessionId(1),
    membership: { state: "in", workstreamId: coreWorkstream.id },
    workstreams: workstreams.slice(0, 4),
    onChange: fn(confirmed)
  }
})

const choose = async (
  canvasElement: HTMLElement,
  userEvent: { click: (element: Element) => Promise<void> },
  name: string
) => {
  const page = within(canvasElement.ownerDocument.body)
  await userEvent.click(page.getByRole("combobox", { name: "Workstream" }))
  await userEvent.click(await findOption(canvasElement, new RegExp(`^${name}`)))
}

/** In a workstream: its link, Move and Detach. */
export const InWorkstream = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: "Workstream Coordinator core" })).toHaveAttribute(
      "href",
      `/workstreams/${coreWorkstream.id}`
    )
  }
})

InWorkstream.test("Detach sends a detach", noSnapshot, async ({ canvas, args, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Detach" }))
  await expect(args.onChange).toHaveBeenCalledWith({
    type: "detach",
    idempotencyKey: expect.any(String)
  })
})

/** Choosing where to move it: the other workstreams. */
export const Moving = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Move…" }))
  }
})

Moving.test(
  "Move sends the workstream chosen, never the one it is in",
  noSnapshot,
  async ({ canvas, canvasElement, args, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(page.getByRole("combobox", { name: "Workstream" }))
    await expect(page.queryByRole("option", { name: /^Workstream Coordinator core/ })).toBeNull()
    await userEvent.click(await findOption(canvasElement, /^Inbox and checker/))
    await userEvent.click(canvas.getByRole("button", { name: "Move" }))
    await expect(args.onChange).toHaveBeenCalledWith({
      type: "attach",
      workstreamId: workstreams[2]!.id,
      idempotencyKey: expect.any(String)
    })
  }
)

/** In none: it can be added to one. */
export const NotInWorkstream = meta.story({ args: { membership: { state: "none" } } })

NotInWorkstream.test(
  "adds it to the workstream chosen",
  noSnapshot,
  async ({ canvas, canvasElement, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Add to a workstream…" }))
    await choose(canvasElement, userEvent, "Desktop packaging")
    await userEvent.click(canvas.getByRole("button", { name: "Add" }))
    await expect(args.onChange).toHaveBeenCalledWith({
      type: "attach",
      workstreamId: workstreams[1]!.id,
      idempotencyKey: expect.any(String)
    })
  }
)

/** The workstream chosen at its start did not take, and why: the Agent Manager could not reach it. */
export const StartFailed = meta.story({
  args: {
    membership: {
      state: "none",
      reason: "The Agent Manager could not reach the Workstream Coordinator."
    }
  }
})

/** Not known yet, as after a start whose reply was lost: never shown as in none. */
export const UnknownYet = meta.story({
  args: { membership: { state: "unknown" } },
  async play({ canvas }) {
    await expect(canvas.getByText("Not known yet")).toBeInTheDocument()
    await expect(canvas.queryByText("None")).toBeNull()
    await expect(canvas.queryByRole("button", { name: /Add to a workstream/ })).toBeNull()
  }
})

/** The Coordinator unavailable: not known, and nothing to change. */
export const Unavailable = meta.story({
  args: {
    membership: { state: "unknown" },
    unavailable: "The Workstream Coordinator is unavailable."
  }
})

/**
 * The Coordinator unavailable while the cache last read it in a workstream:
 * shown, marked as last read, and not changed. Not known, never in none.
 */
export const UnavailableInWorkstream = meta.story({
  args: {
    membership: { state: "unknown", lastRead: coreWorkstream.id },
    unavailable: "The Workstream Coordinator is unavailable."
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: coreWorkstream.title })).toBeInTheDocument()
    await expect(
      canvas.getByText(/as last read; the Workstream Coordinator is unavailable/)
    ).toBeInTheDocument()
    for (const name of ["Move…", "Detach"])
      await expect(canvas.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true")
  }
})

/**
 * Connected again, its feeds still catching up: the workstream last read,
 * marked not confirmed yet, and not changed until the feeds are live.
 */
export const CatchingUpInWorkstream = meta.story({
  args: {
    membership: { state: "unknown", lastRead: coreWorkstream.id },
    blocked: "Waiting for the Workstream Coordinator's record to catch up."
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: coreWorkstream.title })).toBeInTheDocument()
    await expect(canvas.getByText(/as last read; not confirmed yet/)).toBeInTheDocument()
    for (const name of ["Move…", "Detach"]) {
      const button = canvas.getByRole("button", { name })
      await expect(button).toHaveAttribute("aria-disabled", "true")
      await expect(button).toHaveAttribute(
        "title",
        "Waiting for the Workstream Coordinator's record to catch up."
      )
    }
  }
})

const change = held<[MembershipInput], { cursor: number; confirmation: string }>()

/** A detach being saved, until the Coordinator answers. */
export const Saving = meta.story({
  args: {
    membership: { state: "in", workstreamId: workstreams[1]!.id },
    onChange: change.fn
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Detach" }))
    await expect(await canvas.findByText("Detaching…")).toBeInTheDocument()
  }
})

const failing = (outcome: "rejected" | "reply-unconfirmed") =>
  fn(async (input: MembershipInput): Promise<{ cursor: number; confirmation: string }> => {
    throw new WorkstreamActionFailed({
      idempotencyKey: input.idempotencyKey,
      outcome,
      cause: new StoreError({ message: "disk full" })
    })
  })

/** The Coordinator refused the change: said as such, with no Retry. */
export const Refused = meta.story({
  args: { onChange: failing("rejected") },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Detach" }))
    await canvas.findByRole("alert")
  }
})

Refused.test("offers no Retry", noSnapshot, async ({ canvas }) => {
  await expect(canvas.getByRole("alert")).toHaveTextContent(
    "The Workstream Coordinator could not read or write its data."
  )
  await expect(canvas.queryByRole("button", { name: "Retry" })).toBeNull()
})

/** Sent, and no reply came: Retry, with the same change under the same key. */
export const ReplyLost = meta.story({
  args: { onChange: failing("reply-unconfirmed") },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Detach" }))
    await canvas.findByRole("button", { name: "Retry" })
  }
})

ReplyLost.test(
  "Retry sends the same change under the same key",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const [first] = (args.onChange as ReturnType<typeof failing>).mock.calls[0]!
    await userEvent.click(canvas.getByRole("button", { name: "Retry" }))
    await expect(args.onChange).toHaveBeenLastCalledWith(first)
    await expect(args.onChange).toHaveBeenCalledTimes(2)
  }
)

/** A detach answered, and not shown by the feed yet: said, until it is. */
export const Unconfirmed = meta.story({
  args: {
    onChange: fn(async () => ({ cursor: 99, confirmation: "sent-but-unconfirmed" })),
    shows: () => false
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Detach" }))
    await canvas.findByText("Sent. The Workstream Coordinator's feed has not shown it yet.")
  }
})

/** Adding a session to its first workstream on a team's Coordinator: teammates will read it. */
export const FirstOnATeam = meta.story({
  args: { membership: { state: "none" }, sharing: true },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Add to a workstream…" }))
    await canvas.findByText(/Your teammates will be able to read/)
  }
})

/** Whether teammates would read it is not known yet: adding waits, and says why. */
export const FirstSharingUnknown = meta.story({
  args: { membership: { state: "none" }, sharing: "unknown" },
  async play({ canvas, canvasElement, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Add to a workstream…" }))
    await choose(canvasElement, userEvent, "Desktop packaging")
  }
})

FirstSharingUnknown.test("adds nothing yet", noSnapshot, async ({ canvas, args, userEvent }) => {
  const add = canvas.getByRole("button", { name: "Add" })
  await expect(add).toHaveAttribute("aria-disabled", "true")
  await userEvent.click(add)
  await expect(args.onChange).not.toHaveBeenCalled()
})

const sharingNow = settable<boolean | "unknown">(true)
function SharingLater(props: SessionWorkstreamProps) {
  return <SessionWorkstream {...props} sharing={useStore(sharingNow.store)} />
}

/**
 * Added to its first workstream without a reply, and the team's record gone
 * since: sending it again waits as adding it does, under the same words.
 */
export const FirstReplyLost = meta.story({
  args: { membership: { state: "none" }, onChange: failing("reply-unconfirmed") },
  beforeEach: () => sharingNow.set(true),
  render: (args) => <SharingLater {...args} />,
  async play({ canvas, canvasElement, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Add to a workstream…" }))
    await choose(canvasElement, userEvent, "Desktop packaging")
    await userEvent.click(canvas.getByRole("button", { name: "Add" }))
    await canvas.findByRole("button", { name: "Retry" })
    sharingNow.set("unknown")
  }
})

FirstReplyLost.test(
  "sends it again only once it is known who reads it, and says so",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const retry = canvas.getByRole("button", { name: "Retry" })
    await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"))
    await userEvent.click(retry)
    await expect(args.onChange).toHaveBeenCalledOnce()
    sharingNow.set(true)
    await expect(await canvas.findByText(/Your teammates will be able to read/)).toBeVisible()
    await userEvent.click(retry)
    await expect(args.onChange).toHaveBeenCalledTimes(2)
  }
)
