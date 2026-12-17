import { expect } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { session } from "../test/fixtures.ts"
import { loadRouter, withRouter } from "../test/withRouter.tsx"
import { HomeView } from "./HomePage.tsx"

const meta = preview.meta({
  component: HomeView,
  parameters: { layout: "fullscreen" },
  loaders: [loadRouter],
  decorators: [withRouter],
  args: { projects: 2, waiting: [], ready: true }
})

export const NothingWaiting = meta.story()

export const Waiting = meta.story({
  args: {
    waiting: [
      session(1, { title: "Fix the reconnect loop", state: "requires_action" }),
      session(2, { title: "Update the pricing table", agent: "codex", pendingQuestions: 1 })
    ]
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: /Update the pricing table/ })).toHaveTextContent(
      "Codex"
    )
  }
})

export const FirstRun = meta.story({
  args: { projects: 0 },
  async play({ canvas }) {
    await expect(canvas.getByRole("link", { name: "Register a project" })).toBeInTheDocument()
  }
})

export const Loading = meta.story({
  args: { projects: 0, ready: false },
  async play({ canvas }) {
    await expect(canvas.getByRole("heading", { name: "Loading…" })).toBeInTheDocument()
    await expect(canvas.queryByRole("link", { name: "Register a project" })).toBeNull()
  }
})
