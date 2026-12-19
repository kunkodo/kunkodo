import { TriangleAlert } from "lucide-react"
import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { Alert, AlertDescription, AlertTitle } from "./alert.tsx"

const meta = preview.meta({
  component: Alert,
  args: { variant: "default" },
  argTypes: { variant: { control: "select", options: ["default", "destructive"] } },
  render: (args) => (
    <Alert {...args} className="w-96">
      <TriangleAlert />
      <AlertTitle>Codex cannot start sessions</AlertTitle>
      <AlertDescription>Codex is not logged in.</AlertDescription>
    </Alert>
  )
})

export const Default = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent("Codex is not logged in.")
  }
})

export const Destructive = meta.story({ args: { variant: "destructive" } })
