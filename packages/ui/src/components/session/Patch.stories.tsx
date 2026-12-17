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
