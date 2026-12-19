import { expect, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { Button } from "./button.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.tsx"

const meta = preview.meta({
  component: Tooltip,
  args: { defaultOpen: true },
  render: (args) => (
    <div className="p-12">
      <Tooltip {...args}>
        <TooltipTrigger render={<Button variant="outline" />}>Save</TooltipTrigger>
        <TooltipContent>Save the draft</TooltipContent>
      </Tooltip>
    </div>
  )
})

export const Open = meta.story({
  async play() {
    // Once it has faded in.
    const content = await within(document.body).findByText("Save the draft")
    await waitFor(() => expect(content).toBeVisible())
  }
})
