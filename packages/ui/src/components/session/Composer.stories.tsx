import { PromptFailed } from "@kunkodo/client"
import { expect, fn, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { Composer } from "./Composer.tsx"

const meta = preview.meta({
  component: Composer,
  args: {
    onPrompt: fn(async () => ({ confirmation: "confirmed" as const })),
    onCancel: fn(async () => {})
  }
})

export const Keyboard = meta.story({
  args: { cancelLabel: "Cancel turn" },
  async play({ canvas, userEvent, args }) {
    const field = canvas.getByRole("textbox", { name: "Message" })
    await userEvent.type(field, "First line{Shift>}{Enter}{/Shift}second line")
    await expect(field).toHaveValue("First line\nsecond line")
    await userEvent.keyboard("{Enter}")
    await expect(await canvas.findByRole("status")).toHaveTextContent("Prompt confirmed")
    await expect(args.onPrompt).toHaveBeenCalledWith({
      prompt: [{ type: "text", text: "First line\nsecond line" }],
      idempotencyKey: expect.any(String)
    })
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
    const field = canvas.getByRole("textbox", { name: "Message" })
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
    const field = canvas.getByRole("textbox", { name: "Message" })
    await expect(field).toBeDisabled()
    await expect(field).toHaveAccessibleDescription("This session is closed.")
  }
})

export const Accepted = meta.story({
  args: { onPrompt: fn(async () => ({ confirmation: "sent-but-unconfirmed" as const })) },
  async play({ canvas, userEvent }) {
    await userEvent.type(canvas.getByRole("textbox", { name: "Message" }), "Accepted{Enter}")
    await expect(await canvas.findByRole("status")).toHaveTextContent(
      "Prompt accepted, awaiting transcript confirmation"
    )
  }
})
