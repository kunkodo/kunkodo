import { expect } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "./resizable.tsx"

const meta = preview.meta({
  component: ResizablePanelGroup,
  args: { orientation: "horizontal" },
  render: (args) => (
    <ResizablePanelGroup {...args} className="h-48 w-[32rem] rounded-lg border">
      <ResizablePanel defaultSize="35%" minSize="20%">
        <div className="flex h-full items-center justify-center text-sm">Sidebar</div>
      </ResizablePanel>
      <ResizableHandle aria-label="Resize" />
      <ResizablePanel>
        <div className="flex h-full items-center justify-center text-sm">Main</div>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
})

export const Horizontal = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("separator", { name: "Resize" })).toBeInTheDocument()
  }
})

export const Vertical = meta.story({ args: { orientation: "vertical" } })
