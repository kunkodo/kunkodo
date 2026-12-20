import { useState } from "react"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { AppContextProvider } from "../../AppContext.tsx"
import { fakeClient, fakeHost } from "../../test/fakeClient.ts"
import { textContrast } from "../../test/contrast.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { Markdown } from "./Markdown.tsx"
import { loadGrammars } from "../../test/preload.ts"

const meta = preview.meta({
  component: Markdown,
  loaders: [loadGrammars("ts")],
  args: { text: "[Notes](https://example.test/notes)" }
})
const fence = "```ts\n" + Array.from({ length: 1000 }, (_, i) => `const row${i} = ${i}`).join("\n")
const shortFence = "```ts\nconst color = 'blue'\nexport { color }\n```"
const unsafe = [
  "<strong>Raw markup</strong>",
  "![Remote image](https://example.test/image.png)",
  "[Script link](javascript:alert%281%29)",
  "[File link](file:///tmp/private)",
  "[Safe link](https://example.test/notes)"
].join("\n\n")

/** An agent's ordinary answer: headings, a list, a link and a short fence. */
export const Default = meta.story({
  args: {
    text: [
      "## Changes",
      "The config now reads its color from the theme.",
      "- Moved `color` into **config.ts**",
      "- Updated the tests",
      "### Next",
      "See the [notes](https://example.test/notes) before merging.",
      shortFence
    ].join("\n\n")
  }
})

Default.test(
  "keeps an oversized fence plain",
  {
    ...noSnapshot,
    args: { text: shortFence + "\n\n```ts\n" + "const row = 1\n".repeat(2100) + "```" }
  },
  async ({ canvas }) => {
    // Both kinds of block, highlighted and plain, are labelled groups the
    // keyboard can scroll.
    const [short, oversized] = canvas.getAllByRole("group", { name: "Code block" })
    // Once the short fence is highlighted, the oversized one would have been too.
    await waitFor(() => expect(short!.querySelector("span[style]")).not.toBeNull())
    await expect(oversized!.tagName).toBe("PRE")
    await expect(oversized!.querySelectorAll("span")).toHaveLength(0)
  }
)

Default.test("numbers a fence's lines readably", noSnapshot, async ({ canvas }) => {
  const block = canvas.getByRole("group", { name: "Code block" })
  await waitFor(() => expect(block.querySelector("span[style]")).not.toBeNull())
  // The numbers are generated content, which axe does not check.
  const lines = block.querySelectorAll("code > span")
  await expect(lines.length).toBeGreaterThan(0)
  for (const line of lines) await expect(textContrast(line, "::before")).toBeGreaterThanOrEqual(4.5)
})

/** A long fence still being written: plain until it closes. */
export const Streaming = meta.story({
  args: { text: fence, streaming: true },
  async play({ canvas }) {
    const plain = canvas.getByRole("group", { name: "Code block" })
    await expect(plain.tagName).toBe("PRE")
    await expect(plain).toHaveTextContent("const row999 = 999")
    await expect(plain.querySelectorAll("span")).toHaveLength(0)
  }
})

/** The streaming fence, with a way to close it. */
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

Streaming.test(
  "highlights the fence once it closes",
  { ...noSnapshot, render: () => <StreamingFence /> },
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Close fence" }))
    await waitFor(() =>
      expect(
        canvas.getByRole("group", { name: "Code block" }).querySelector("span[style]")
      ).not.toBeNull()
    )
  }
)

/** The same fence once its closing line has come: highlighted. */
export const StreamingClosed = meta.story({
  args: { text: fence + "\n```", streaming: true },
  async play({ canvas }) {
    const block = canvas.getByRole("group", { name: "Code block" })
    // The snapshot waits for the highlighted picture, not the plain one.
    await waitFor(() => expect(block.querySelector("span[style]")).not.toBeNull(), {
      timeout: 5000
    })
    await expect(block.tagName).not.toBe("PRE")
    await expect(block).toHaveTextContent("const row999 = 999")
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

const linkDialog = () => within(document.body).findByRole("dialog", { name: "Open external link?" })

/** A link clicked outside the desktop app, which cannot open it. */
export const ExternalLinkDialog = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Notes" }))
    await linkDialog()
  }
})

ExternalLinkDialog.test(
  "says links open in the desktop app, and Escape closes",
  noSnapshot,
  async ({ userEvent }) => {
    const dialog = await linkDialog()
    await expect(within(dialog).getByText(/available in the desktop app/)).toBeVisible()
    await expect(within(dialog).getByRole("button", { name: "Open link" })).toBeDisabled()
    await expect(within(dialog).getByRole("button", { name: "Copy link" })).toBeDisabled()
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
  }
)

const openExternal = fn(async (_url: string) => {})
const copyText = fn(async (_text: string) => {})

/** A link clicked in the desktop app, which can open and copy it. */
export const ExternalLinkDialogOnDesktop = meta.story({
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
    await userEvent.click(canvas.getByRole("button", { name: "Notes" }))
    await linkDialog()
  }
})

ExternalLinkDialogOnDesktop.test(
  "copies and opens the link through the host",
  noSnapshot,
  async ({ userEvent }) => {
    const dialog = await linkDialog()
    // Clicking the link only asks.
    await expect(openExternal).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole("button", { name: "Copy link" }))
    await expect(copyText).toHaveBeenCalledWith("https://example.test/notes")
    await expect(await within(dialog).findByText("Link copied.")).toBeVisible()
    await userEvent.click(within(dialog).getByRole("button", { name: "Open link" }))
    await expect(openExternal).toHaveBeenCalledWith("https://example.test/notes")
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
  }
)

ExternalLinkDialogOnDesktop.test(
  "keeps the keyboard in the dialog",
  noSnapshot,
  async ({ userEvent }) => {
    // The page behind is hidden from assistive technology but not inert, so
    // axe asks for review: Tab and Shift+Tab must not leave the dialog.
    const dialog = await linkDialog()
    const names = async (keys: string) => {
      const seen = []
      for (let i = 0; i < 4; i++) {
        await userEvent.keyboard(keys)
        // Past either end, focus lands on a guard, which sends it back in.
        await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))
        seen.push(document.activeElement?.textContent)
      }
      return seen
    }
    await expect(await names("{Tab}")).toEqual(
      expect.arrayContaining(["Close", "Copy link", "Open link"])
    )
    await expect(await names("{Shift>}{Tab}{/Shift}")).toEqual(
      expect.arrayContaining(["Close", "Copy link", "Open link"])
    )
  }
)
