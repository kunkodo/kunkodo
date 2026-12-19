import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { ShellLayout } from "./ShellLayout.tsx"

const meta = preview.meta({
  component: ShellLayout,
  parameters: { layout: "fullscreen" },
  args: {
    sidebar: <div className="h-full bg-sidebar p-2 text-sm">Sidebar</div>,
    children: <div className="p-6 text-sm">Main area</div>
  }
})

export const Default = meta.story({
  async play({ canvas }) {
    await expect(
      canvas.getByRole("complementary", { name: "Projects and sessions" })
    ).toBeInTheDocument()
    await expect(canvas.getByRole("main")).toHaveTextContent("Main area")
    await expect(canvas.getByRole("separator", { name: "Resize the sidebar" })).toBeInTheDocument()
  }
})
