import { InvalidConfigOption } from "@kunkodo/protocol"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { claudeOptions, codexOptions, defaults, readyStatus } from "../test/fixtures.ts"
import { SettingsView } from "./SettingsPage.tsx"

const meta = preview.meta({
  component: SettingsView,
  parameters: { layout: "fullscreen" },
  args: {
    agents: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }
    },
    onSetDefaultMode: fn(async () => {})
  }
})

export const Defaults = meta.story({
  async play({ canvas, canvasElement, args, userEvent }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    const save = codex.getByRole("button", { name: "Save" })
    // Disabled, and still focusable.
    await expect(save).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(codex.getByRole("combobox", { name: "Default mode" }))
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(await page.findByRole("option", { name: "Auto" }))
    await expect(codex.getByRole("alert")).toHaveTextContent("Auto loosens permissions")
    await userEvent.click(save)
    await expect(args.onSetDefaultMode).toHaveBeenCalledWith("codex", "auto")
  }
})

export const LooseningDefault = meta.story({
  args: {
    agents: {
      claude: {
        status: readyStatus.claude,
        options: claudeOptions,
        defaults: { mode: "acceptEdits", standardMode: "default" }
      },
      codex: { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }
    }
  },
  async play({ canvas }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await expect(claude.getByRole("alert")).toHaveTextContent("Accept edits loosens permissions")
  }
})

export const Refused = meta.story({
  args: {
    onSetDefaultMode: fn(async (_agent, mode) => {
      throw new InvalidConfigOption({ configId: "mode", value: mode })
    })
  },
  async play({ canvas, canvasElement, userEvent }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(await page.findByRole("option", { name: /Accept edits/ }))
    await userEvent.click(claude.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(claude.getAllByRole("alert").at(-1)).toHaveTextContent(
        'The agent does not accept the mode "acceptEdits".'
      )
    )
  }
})

export const AgentProblems = meta.story({
  args: {
    agents: {
      claude: {
        status: { ...readyStatus.claude, version: "2.1.1" },
        options: claudeOptions,
        defaults: defaults.claude
      },
      codex: {
        status: { found: false, requiredVersion: "0.177.4", loggedIn: false },
        options: { ...codexOptions, modelsFrom: "fallback", models: [] },
        defaults: defaults.codex
      }
    }
  }
})

export const Loading = meta.story({ args: { agents: { claude: {}, codex: {} } } })

export const StatusUnknown = meta.story({
  args: {
    agents: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: {
        statusError: { _tag: "AgentError", agent: "codex", message: "Could not check Codex." },
        options: codexOptions,
        defaults: defaults.codex
      }
    }
  },
  async play({ canvas }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    await expect(
      codex.getByText("Could not be checked: Could not check Codex.")
    ).toBeInTheDocument()
  }
})
