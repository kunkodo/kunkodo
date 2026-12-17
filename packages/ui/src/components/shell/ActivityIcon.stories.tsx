import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { ActivityIcon } from "./ActivityIcon.tsx"

const meta = preview.meta({
  component: ActivityIcon,
  args: { activity: "working" },
  argTypes: {
    activity: { control: "select", options: ["working", "needs-input", "idle", "closed"] }
  }
})

export const Working = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("img", { name: "Working" })).toBeInTheDocument()
  }
})

export const NeedsInput = meta.story({ args: { activity: "needs-input" } })

export const Idle = meta.story({ args: { activity: "idle" } })

export const Closed = meta.story({ args: { activity: "closed" } })
