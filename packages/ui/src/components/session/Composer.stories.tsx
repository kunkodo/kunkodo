import { PromptFailed } from "@kunkodo/client"
import type { UserMessageId } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { AppMemoryProvider } from "../../AppMemory.tsx"
import { held } from "../../test/held.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { Composer } from "./Composer.tsx"

const meta = preview.meta({
  component: Composer,
  args: {
    draftKey: "session",
    onPrompt: fn(async () => ({ confirmation: "confirmed" as const })),
    onCancel: fn(async () => {})
  }
})

export const Default = meta.story({ args: { cancelLabel: "Cancel turn" } })

Default.test(
  "Enter sends, Shift+Enter adds a line, Cancel cancels the turn",
  noSnapshot,
  async ({ canvas, userEvent, args }) => {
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
)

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

export const SentUnconfirmed = meta.story({
  args: {
    onPrompt: fn(async () => ({
      confirmation: "sent-but-unconfirmed" as const,
      messageId: sentId
    }))
  },
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "Accepted{Enter}")
    await waitFor(() =>
      expect(canvas.getByRole("status")).toHaveTextContent(
        "Prompt sent; waiting for the transcript to show it."
      )
    )
  }
})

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

SentUnconfirmed.test(
  "clears once the transcript shows the prompt",
  { ...noSnapshot, render: (args) => <UntilShown {...args} /> },
  async ({ canvas, userEvent }) => {
    // Gone once the transcript has it, without another keystroke.
    await userEvent.click(canvas.getByRole("button", { name: "Transcript shows it" }))
    await expect(canvas.getByRole("status")).toHaveTextContent("")
  }
)

const sending = held<
  [input: { idempotencyKey: string }],
  { confirmation: "confirmed" | "sent-but-unconfirmed"; messageId?: UserMessageId }
>()

export const Sending = meta.story({
  args: { onPrompt: sending.fn },
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "Only once{Enter}")
  }
})

/** The composer, in the page's memory, as a session page left and opened again. */
function LeaveAndReturn(props: React.ComponentProps<typeof Composer>) {
  const [open, setOpen] = useState(true)
  return (
    <AppMemoryProvider>
      {open ? <Composer {...props} /> : <p>Another session</p>}
      <button type="button" onClick={() => setOpen(!open)}>
        {open ? "Leave" : "Return"}
      </button>
    </AppMemoryProvider>
  )
}

/** The render of each test below: the composer left and opened again. */
const awayAndBack = (args: React.ComponentProps<typeof Composer>) => <LeaveAndReturn {...args} />

Sending.test(
  "a send still under way on return is shown, and is not sent again",
  { ...noSnapshot, render: awayAndBack },
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Leave" }))
    await userEvent.click(canvas.getByRole("button", { name: "Return" }))
    // Still being sent: shown so, and not sent again.
    const field = canvas.getByRole("textbox", { name: "Prompt" })
    await expect(field).toHaveValue("Only once")
    await expect(field).toHaveAttribute("readonly")
    await expect(canvas.getByRole("button", { name: "Sending…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await userEvent.click(field)
    await userEvent.keyboard("{Enter}")
    await expect(sending.fn).toHaveBeenCalledOnce()
    sending.resolve({ confirmation: "confirmed" })
    await waitFor(() => expect(field).toHaveValue(""))
  }
)

Sending.test(
  "a send that failed while away can be retried under its key",
  { ...noSnapshot, render: awayAndBack },
  async ({ canvas, userEvent }) => {
    const field = () => canvas.getByRole("textbox", { name: "Prompt" })
    // Still sending on return: the prompt sent cannot be edited under its key.
    await userEvent.click(canvas.getByRole("button", { name: "Leave" }))
    await userEvent.click(canvas.getByRole("button", { name: "Return" }))
    await userEvent.type(field(), " and more")
    await expect(field()).toHaveValue("Only once")
    // It fails while the engineer is away again.
    await userEvent.click(canvas.getByRole("button", { name: "Leave" }))
    const key = sending.fn.mock.calls[0]?.[0].idempotencyKey ?? ""
    sending.reject(new PromptFailed({ cause: { _tag: "RpcClientError" }, idempotencyKey: key }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.click(canvas.getByRole("button", { name: "Return" }))
    await expect(await canvas.findByRole("alert")).toHaveTextContent("Could not send the prompt.")
    await expect(field()).toHaveValue("Only once")
    await userEvent.click(canvas.getByRole("button", { name: "Retry prompt" }))
    // The same text under the same key: nothing new hides behind a key already used.
    await expect(sending.fn).toHaveBeenLastCalledWith({
      prompt: [{ type: "text", text: "Only once" }],
      idempotencyKey: key
    })
  }
)

Sending.test(
  "a send accepted while away says so on return",
  { ...noSnapshot, render: awayAndBack },
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Leave" }))
    sending.resolve({ confirmation: "sent-but-unconfirmed", messageId: sentId })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await userEvent.click(canvas.getByRole("button", { name: "Return" }))
    // Sent, and still not in the transcript: the box says so on return.
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toHaveValue("")
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Prompt sent; waiting for the transcript to show it."
    )
  }
)

const rejected = fn(async (_input: { idempotencyKey: string }) => {
  throw new PromptFailed({ cause: { _tag: "RpcClientError" }, idempotencyKey: "first-key" })
})

export const SendFailed = meta.story({
  args: { onPrompt: rejected },
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), "First{Enter}")
    await canvas.findByRole("alert")
  }
})

SendFailed.test(
  "keeps the text and Retry sends it under the key that failed",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent("Could not send the prompt.")
    await expect(canvas.getByRole("textbox", { name: "Prompt" })).toHaveValue("First")
    await userEvent.click(canvas.getByRole("button", { name: "Retry prompt" }))
    await waitFor(() => expect(rejected).toHaveBeenCalledTimes(2))
    await expect(rejected).toHaveBeenLastCalledWith({
      idempotencyKey: "first-key",
      prompt: [{ type: "text", text: "First" }]
    })
  }
)

SendFailed.test(
  "Edit as new prompt sends under a new key",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Edit as new prompt" }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Prompt" }), " and second{Enter}")
    // A changed prompt is a new one: a key of its own, never the first's.
    await waitFor(() => expect(rejected).toHaveBeenCalledTimes(2))
    const [first, second] = rejected.mock.calls.map(([input]) => input.idempotencyKey)
    await expect(second).not.toBe(first)
    await expect(rejected).toHaveBeenLastCalledWith({
      prompt: [{ type: "text", text: "First and second" }],
      idempotencyKey: second
    })
  }
)
