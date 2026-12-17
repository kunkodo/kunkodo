import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { Label } from "./label.tsx"
import { RadioGroup, RadioGroupItem } from "./radio-group.tsx"

const meta = preview.meta({
  component: RadioGroup,
  args: { defaultValue: "worktree", "aria-label": "Checkout" },
  render: (args) => (
    <RadioGroup {...args} className="w-64">
      <Label className="font-normal">
        <RadioGroupItem value="worktree" />A worktree of its own
      </Label>
      <Label className="font-normal">
        <RadioGroupItem value="shared" />
        The project's checkout
      </Label>
    </RadioGroup>
  )
})

export const Default = meta.story({
  async play({ canvas, userEvent }) {
    const shared = canvas.getByRole("radio", { name: "The project's checkout" })
    await userEvent.click(shared)
    await expect(shared).toBeChecked()
    await expect(canvas.getByRole("radio", { name: "A worktree of its own" })).not.toBeChecked()
  }
})

export const Disabled = meta.story({ args: { disabled: true } })
