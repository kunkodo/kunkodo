import preview from "../../../.storybook/preview.ts"
import { Input } from "./input.tsx"
import { Label } from "./label.tsx"

const meta = preview.meta({
  component: Label,
  args: { children: "Name", htmlFor: "label-story-input" },
  render: (args) => (
    <div className="flex w-80 flex-col gap-1.5">
      <Label {...args} />
      <Input id="label-story-input" />
    </div>
  )
})

export const Default = meta.story()
