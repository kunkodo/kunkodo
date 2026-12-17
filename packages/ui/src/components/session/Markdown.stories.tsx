import { useState } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { AppContextProvider } from "../../AppContext.tsx"
import { fakeClient, fakeHost } from "../../test/fakeClient.ts"
import { Markdown } from "./Markdown.tsx"

const meta = preview.meta({
  component: Markdown,
  args: { text: "[Notes](https://example.test/notes)" }
})
const fence = "```ts\n" + Array.from({ length: 1000 }, (_, i) => `const row${i} = ${i}`).join("\n")
const unsafe = [
  "<strong>Raw markup</strong>",
  "![Remote image](https://example.test/image.png)",
  "[Script link](javascript:alert%281%29)",
  "[File link](file:///tmp/private)",
  "[Safe link](https://example.test/notes)"
].join("\n\n")

function StreamingFence() {
  const [closed, setClosed] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setClosed(true)}>
        Close fence
      </button>
      <Markdown text={closed ? fence + "\n```" : fence} streaming />
    </>
  )
}

export const Streaming = meta.story({
  render: () => <StreamingFence />,
  async play({ canvas, userEvent }) {
    const plain = canvas.getByLabelText("Code block")
    await expect(plain.tagName).toBe("PRE")
    await expect(plain).toHaveTextContent("const row999 = 999")
    await expect(plain.querySelectorAll("span")).toHaveLength(0)
    await userEvent.click(canvas.getByRole("button", { name: "Close fence" }))
    await waitFor(() =>
      expect(canvas.getByLabelText("Code block").querySelector("span[style]")).not.toBeNull()
    )
  }
})

export const Oversized = meta.story({
  args: { text: "```ts\n" + "const row = 1\n".repeat(2100) + "```" },
  async play({ canvas }) {
    await expect(canvas.getByLabelText("Code block").querySelectorAll("span")).toHaveLength(0)
  }
})

export const UntrustedContent = meta.story({
  args: { text: unsafe },
  async play({ canvas, canvasElement }) {
    await expect(canvasElement.querySelector("strong, [data-streamdown=strong]")).toBeNull()
    await expect(canvasElement.querySelector("img")).toBeNull()
    await expect(canvas.getByText("<strong>Raw markup</strong>")).toBeVisible()
    await expect(canvas.queryByRole("link", { name: "Script link" })).toBeNull()
    await expect(canvas.queryByRole("link", { name: "File link" })).toBeNull()
    await expect(canvas.queryByRole("button", { name: "Script link" })).toBeNull()
    await expect(canvas.queryByRole("button", { name: "File link" })).toBeNull()
    await expect(canvas.getByRole("button", { name: "Safe link" })).toBeVisible()
  }
})

export const NonDesktop = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Notes" }))
    const dialog = await within(document.body).findByRole("dialog", { name: "Open external link?" })
    await expect(within(dialog).getByText(/available in the desktop app/)).toBeVisible()
    await expect(within(dialog).getByRole("button", { name: "Open link" })).toBeDisabled()
    await expect(within(dialog).getByRole("button", { name: "Copy link" })).toBeDisabled()
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
  }
})

const openExternal = fn(async (_url: string) => {})
const copyText = fn(async (_text: string) => {})
export const DesktopLinks = meta.story({
  decorators: [
    (Story) => (
      <AppContextProvider
        value={{
          client: fakeClient().client,
          config: fakeHost(undefined, { openExternal, copyText }).config
        }}
      >
        <Story />
      </AppContextProvider>
    )
  ],
  async play({ canvas, userEvent }) {
    const notes = canvas.getByRole("button", { name: "Notes" })
    await userEvent.click(notes)
    const dialog = await within(document.body).findByRole("dialog", { name: "Open external link?" })
    await expect(openExternal).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Copy link" }))
    await expect(copyText).toHaveBeenCalledWith("https://example.test/notes")
    await expect(await within(dialog).findByText("Link copied.")).toBeVisible()
    await userEvent.click(within(dialog).getByRole("button", { name: "Open link" }))
    await expect(openExternal).toHaveBeenCalledWith("https://example.test/notes")
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
  }
})
