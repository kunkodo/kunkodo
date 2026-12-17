import { expect } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { project, session } from "../test/fixtures.ts"
import { SessionView } from "./SessionPage.tsx"

const meta = preview.meta({
  component: SessionView,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <div className="h-96">
        <Story />
      </div>
    )
  ],
  args: {
    session: session(1, { title: "Add the projects page", state: "running" }),
    project: project(1, { name: "kunkodo" }),
    ready: true
  }
})

export const Claude = meta.story({
  async play({ canvas }) {
    await expect(canvas.getByRole("heading", { name: "Add the projects page" })).toBeInTheDocument()
    await expect(canvas.getByText(/Claude · kunkodo · Working/)).toBeInTheDocument()
  }
})

export const CodexNeedsInput = meta.story({
  args: { session: session(2, { agent: "codex", pendingQuestions: 1, title: "Pricing table" }) }
})

export const Missing = meta.story({ args: { session: undefined, project: undefined } })

export const Loading = meta.story({
  args: { session: undefined, project: undefined, ready: false }
})
