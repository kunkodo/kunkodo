import { useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { claudeOptions, now, session } from "../../test/fixtures.ts"
import { SessionHeader } from "./SessionHeader.tsx"

const meta = preview.meta({
  component: SessionHeader,
  args: {
    session: session(1, { title: "Working session" }),
    options: claudeOptions,
    onOptions: fn(),
    onRename: fn(async () => {}),
    onConfig: fn(async () => {}),
    onClose: fn(async () => {}),
    onRemove: fn(async () => {})
  }
})

export const ReturnsFocus = meta.story({
  async play({ canvas, userEvent }) {
    const rename = canvas.getByRole("button", { name: "Rename" })
    await userEvent.click(rename)
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(rename).toHaveFocus())
    const mode = canvas.getByRole("button", { name: "Mode: Ask" })
    await userEvent.click(mode)
    await userEvent.click(canvas.getByRole("button", { name: "Keep unchanged" }))
    await expect(mode).toHaveFocus()
  }
})

function ClosingHeader({ args }: { readonly args: React.ComponentProps<typeof SessionHeader> }) {
  const [closed, setClosed] = useState(false)
  const [removed, setRemoved] = useState(false)
  const checkout = args.session.checkout
  return (
    <SessionHeader
      {...args}
      session={{
        ...args.session,
        ...(closed ? { closedAt: now } : {}),
        checkout: checkout.type === "worktree" ? { ...checkout, removed } : checkout
      }}
      onClose={async () => {
        setClosed(true)
      }}
      onRemove={async () => {
        setRemoved(true)
      }}
    />
  )
}

export const RemovedControl = meta.story({
  render: (args) => <ClosingHeader args={args} />,
  async play({ canvas, userEvent }) {
    const heading = canvas.getByRole("heading", { name: "Working session" })
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    await userEvent.click(canvas.getByRole("button", { name: "Close permanently" }))
    await waitFor(() => expect(heading).toHaveFocus())
    await userEvent.click(canvas.getByRole("button", { name: "Remove worktree" }))
    await userEvent.click(canvas.getByRole("button", { name: "Remove checkout" }))
    await waitFor(() => expect(heading).toHaveFocus())
  }
})
