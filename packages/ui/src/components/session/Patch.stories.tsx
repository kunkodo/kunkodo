import { expect, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { patch } from "../../test/chatFixtures.ts"
import { textContrast } from "../../test/contrast.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { Patch } from "./Patch.tsx"
import { loadPatch } from "../../test/preload.ts"

const meta = preview.meta({ component: Patch, loaders: [loadPatch], args: { patch } })

export const AbsolutePaths = meta.story({
  async play({ canvas }) {
    // Any path: a test may change it.
    const code = canvas.getByRole("group", { name: /^Diff for / })
    await expect(code).toHaveTextContent("export const color")
    await waitFor(() => expect(code.querySelector(".session-diff-token")).not.toBeNull())
  }
})

AbsolutePaths.test("names the diff by its absolute path", noSnapshot, async ({ canvas }) => {
  await expect(
    canvas.getByRole("group", { name: "Diff for /project/src/config.ts" })
  ).toBeInTheDocument()
})

AbsolutePaths.test(
  "keeps its line numbers readable on every row",
  noSnapshot,
  async ({ canvas }) => {
    // Axe leaves the numbers for review, as too short to judge.
    const numbers = canvas.getByRole("group").querySelectorAll("[aria-hidden=true]")
    await expect(numbers.length).toBeGreaterThan(0)
    for (const number of numbers) await expect(textContrast(number)).toBeGreaterThanOrEqual(4.5)
  }
)

AbsolutePaths.test(
  "shows a path's spaces as they are",
  {
    ...noSnapshot,
    args: { patch: patch.replaceAll("/project/src/config.ts", "/project/src/a  b.ts") }
  },
  async ({ canvas }) => {
    const caption = canvas.getByText(/a {2}b\.ts|a b\.ts/, { selector: "figcaption" })
    await expect(caption.innerText).toBe("/project/src/a  b.ts")
  }
)

export const UnsupportedPatch = meta.story({
  args: { patch: "Binary files differ" },
  async play({ canvas }) {
    await expect(canvas.getByText("Binary files differ")).toBeVisible()
  }
})
