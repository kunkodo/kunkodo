import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { Input } from "./input.tsx"

const meta = preview.meta({
  component: Input,
  args: { "aria-label": "Folder", placeholder: "/Users/you/code/project" },
  decorators: [
    (Story) => (
      <div className="w-80">
        <Story />
      </div>
    )
  ]
})

/** Empty, showing its placeholder. */
export const Default = meta.story()

Default.test("takes what is typed", noSnapshot, async ({ canvas, userEvent }) => {
  const input = canvas.getByRole("textbox", { name: "Folder" })
  await userEvent.type(input, "/code/kunkodo")
  await expect(input).toHaveValue("/code/kunkodo")
})

export const Invalid = meta.story({ args: { "aria-invalid": true, defaultValue: "code/kunkodo" } })

export const Disabled = meta.story({ args: { disabled: true, defaultValue: "/code/kunkodo" } })
