import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { claudeOptions, codexOptions, readyStatus } from "../../test/fixtures.ts"
import { AgentStatusWarning, LoosensWarning } from "./Warnings.tsx"

const meta = preview.meta({
  component: AgentStatusWarning,
  args: { agent: "codex", status: readyStatus.codex },
  decorators: [
    (Story) => (
      <div className="w-96">
        <Story />
      </div>
    )
  ]
})

export const Missing = meta.story({
  args: { agent: "codex", status: { found: false, requiredVersion: "0.177.4", loggedIn: false } },
  async play({ canvas }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Codex is not installed. Install version 0.177.4 or later, then check again."
    )
  }
})

export const CheckAgain = meta.story({
  args: {
    agent: "codex",
    status: { ...readyStatus.codex, loggedIn: false },
    onCheckAgain: fn()
  },
  async play({ canvas, args, userEvent }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent("Run `codex login` in a terminal")
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await expect(args.onCheckAgain).toHaveBeenCalledOnce()
  }
})

export const TooOld = meta.story({
  args: {
    agent: "claude",
    status: { ...readyStatus.claude, version: "2.1.1" }
  }
})

export const NotLoggedIn = meta.story({
  args: { agent: "codex", status: { ...readyStatus.codex, loggedIn: false } }
})

export const Ready = meta.story({
  async play({ canvas }) {
    await expect(canvas.queryByRole("alert")).toBeNull()
  }
})

export const LoosensClaude = meta.story({
  render: () => <LoosensWarning agent="claude" mode={claudeOptions.modes[2]!} />
})

export const LoosensCodex = meta.story({
  render: () => <LoosensWarning agent="codex" mode={codexOptions.modes[4]!} />
})
