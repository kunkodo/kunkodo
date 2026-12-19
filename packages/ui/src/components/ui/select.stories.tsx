import { expect, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select.tsx"

const modes = [
  { value: "default", label: "Default" },
  { value: "acceptEdits", label: "Accept edits" },
  { value: "plan", label: "Plan" }
]

const meta = preview.meta({
  component: Select,
  args: { defaultValue: "default", items: modes },
  render: (args) => (
    <Select {...args}>
      <SelectTrigger aria-label="Mode" className="w-48">
        <SelectValue />
      </SelectTrigger>
      <SelectContent aria-label="Mode">
        {modes.map((mode) => (
          <SelectItem key={mode.value} value={mode.value}>
            {mode.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
})

export const Default = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Default")
  }
})

Default.test(
  "chooses an option from the list",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const trigger = canvas.getByRole("combobox", { name: "Mode" })
    await userEvent.click(trigger)
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(await page.findByRole("option", { name: "Plan" }))
    await expect(trigger).toHaveTextContent("Plan")
  }
)

export const Disabled = meta.story({ args: { disabled: true } })
