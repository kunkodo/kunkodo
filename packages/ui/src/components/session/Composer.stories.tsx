import { PromptFailed } from "@kunkodo/client"
import type { UserMessageId } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { Composer } from "./Composer.tsx"

const meta = preview.meta({
  component: Composer,
  args: {
    draftKey: "session",
    onPrompt: fn(async () => ({ confirmation: "confirmed" as const })),
    onCancel: fn(async () => {})
  }
})

export const Keyboard = meta.story({
  args: { cancelLabel: "Cancel turn" },
  async play({ canvas, userEvent, args }) {
    const field = canvas.getByRole("textbox", { name: "Prompt" })
    // Says how to send.
    await expect(field).toHaveAccessibleDescription(/Enter to send, Shift\+Enter for a new line/)
    await userEvent.type(field, "First line{Shift>}{Enter}{/Shift}second line")
    await expect(field).toHaveValue("First line\nsecond line")
    await userEvent.keyboard("{Enter}")
    await expect(args.onPrompt).toHaveBeenCalledWith({
      prompt: [{ type: "text", text: "First line\nsecond line" }],
      idempotencyKey: expect.any(String)
    })
    await waitFor(() => expect(field).toHaveValue(""))
    // Confirmed: the transcript shows it, so nothing repeats it here.
    await expect(canvas.getByRole("status")).toHaveTextContent("")
    await userEvent.click(canvas.getByRole("button", { name: "Cancel turn" }))
    await expect(args.onCancel).toHaveBeenCalledOnce()
  }
})

const retry = fn(async () => ({ confirmation: "confirmed" as const }))
export const Retry = meta.story({
  args: { onPrompt: retry },
  async play({ canvas, userEvent }) {
    retry.mockRejectedValueOnce(
      new PromptFailed({ cause: { _tag: "RpcClientError" }, idempotencyKey: "lost-reply-key" })
    )
    const field = canvas.getByRole("textbox", { name: "Prompt" })
    await userEvent.type(field, "Keep this text{Enter}")
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Could not send the prompt.")
    await expect(field).toHaveValue("Keep this text")
    await userEvent.click(canvas.getByRole("button", { name: "Retry prompt" }))
    await waitFor(() =>
      expect(retry).toHaveBeenLastCalledWith({
        idempotencyKey: "lost-reply-key",
        prompt: [{ type: "text", text: "Keep this text" }]
      })
    )
  }
})

export const Closed = meta.story({
  args: { disabledReason: "This session is closed." },
  async play({ canvas }) {
    const field = canvas.getByRole("textbox", { name: "Prompt" })
    await expect(field).toBeDisabled()
    await expect(field).toHaveAccessibleDescription(/This session is closed\./)
  }
})

export const NotConnected = meta.story({
  args: { blockedReason: "Not connected to the Agent Manager.", cancelLabel: "Cancel turn" },
  async play({ canvas, args, userEvent }) {
    const field = canvas.getByRole("textbox", { name: "Prompt" })
    // The draft can still be written; it waits to be sent.
    await userEvent.type(field, "Later{Enter}")
    await expect(field).toHaveValue("Later")
    await expect(args.onPrompt).not.toHaveBeenCalled()
    await expect(field).toHaveAccessibleDescription(/Not connected to the Agent Manager\./)
    await expect(canvas.getByRole("button", { name: "Send" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("button", { name: "Cancel turn" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

const sentId = "sent" as UserMessageId

/** The composer beside a transcript that comes to show the prompt. */
function UntilShown(props: React.ComponentProps<typeof Composer>) {
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set())
  return (
    <>
      <Composer {...props} shown={shown} />
      <button type="button" onClick={() => setShown(new Set([sentId]))}>
        Transcript shows it
      </button>
    </>
  )
}

export const Accepted = meta.story({
  args: {
    onPrompt: fn(async () => ({
      confirmation: "sent-but-unconfirmed" as const,
      messageId: sentId
    }))
  },
  render: (args) => <UntilShown {...args} />,
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "Accepted{Enter}")
    await expect(await canvas.findByRole("status")).toHaveTextContent(
      "Prompt sent; waiting for the transcript to show it."
    )
    // Gone once the transcript has it, without another keystroke.
    await userEvent.click(canvas.getByRole("button", { name: "Transcript shows it" }))
    await expect(canvas.getByRole("status")).toHaveTextContent("")
  }
})
