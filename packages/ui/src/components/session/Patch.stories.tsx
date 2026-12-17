import { expect, waitFor } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { patch } from "../../test/chatFixtures.ts"
import { Patch } from "./Patch.tsx"

const meta = preview.meta({ component: Patch, args: { patch } })

export const AbsolutePaths = meta.story({
  async play({ canvas }) {
    const code = canvas.getByLabelText("Diff for /project/src/config.ts")
    await expect(code).toHaveTextContent("export const color")
    await waitFor(() => expect(code.querySelector(".session-diff-token")).not.toBeNull())
  }
})

export const UnsupportedPatch = meta.story({
  args: { patch: "Binary files differ" },
  async play({ canvas }) {
    await expect(canvas.getByText("Binary files differ")).toBeVisible()
  }
})

export const NameWithSpaces = meta.story({
  args: { patch: patch.replaceAll("/project/src/config.ts", "/project/src/a  b.ts") },
  async play({ canvas }) {
    // A path is shown as it is, spaces included.
    const caption = canvas.getByText(/a {2}b\.ts|a b\.ts/, { selector: "figcaption" })
    await expect(caption.innerText).toBe("/project/src/a  b.ts")
  }
})
