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
    await userEvent.click(await page.findByRole("option", { name: /^Auto/ }))
    await expect(codex.getByRole("alert")).toHaveTextContent("Auto loosens permissions")
    // Marked until it is saved.
    await expect(codex.getByText("Not saved yet.")).toBeInTheDocument()
    await userEvent.click(save)
    await expect(args.onSetDefaultMode).toHaveBeenCalledWith("codex", "auto")
    // And then says so.
    await expect(await codex.findByText("Saved.")).toBeInTheDocument()
    await expect(codex.queryByText("Not saved yet.")).toBeNull()
  }
})

export const LockedWhileSaving = meta.story({
  args: { onSetDefaultMode: fn(() => new Promise<never>(() => {})) },
  async play({ canvas, canvasElement, userEvent }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(await page.findByRole("option", { name: /^Accept edits/ }))
    await userEvent.click(claude.getByRole("button", { name: "Save" }))
    await expect(claude.getByRole("button", { name: "Saving…" })).toBeInTheDocument()
    // What is shown is what was sent: it cannot be changed before the answer.
    await expect(claude.getByRole("combobox", { name: "Default mode" })).toBeDisabled()
  }
})

export const LoosensMarked = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    const page = within(canvasElement.ownerDocument.body)
    await expect(await page.findByRole("option", { name: /^Accept edits/ })).toHaveTextContent(
      "loosens permissions"
    )
    await expect(page.getByRole("option", { name: /^Ask/ })).toHaveTextContent("Ask (standard)")
    await expect(page.getByRole("option", { name: /^Ask/ })).not.toHaveTextContent("loosens")
    await userEvent.keyboard("{Escape}")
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
    // The mode's name, not its id.
    await waitFor(() =>
      expect(claude.getAllByRole("alert").at(-1)).toHaveTextContent(
        'The agent does not accept the mode "Accept edits".'
      )
    )
    // About that value only: another clears it.
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await page.findByRole("option", { name: /^Plan/ }))
    await expect(claude.queryByText(/does not accept/)).toBeNull()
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

export const Loading = meta.story({
  args: { agents: { claude: {}, codex: {} } },
  async play({ canvas }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await expect(claude.getByRole("combobox", { name: "Default mode" })).toHaveTextContent(
      "Loading…"
    )
    // Looks disabled, not only is.
    await expect(getComputedStyle(claude.getByRole("button", { name: "Save" })).opacity).toBe("0.5")
  }
})

export const ReadFailed = meta.story({
  args: {
    agents: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: {
        status: readyStatus.codex,
        options: codexOptions,
        error: { _tag: "StoreError", message: "disk full" }
      }
    },
    onRetry: fn()
  },
  async play({ canvas, args, userEvent }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    // Not "Loading…" forever, and not a dead end.
    await expect(codex.getByRole("combobox", { name: "Default mode" })).toHaveTextContent(
      "Unavailable"
    )
    await userEvent.click(codex.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledWith("codex")
  }
})

export const NotConnected = meta.story({
  args: { unavailable: "Not connected to the Agent Manager." },
  async play({ canvas }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await expect(claude.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(claude.getByText("Not connected to the Agent Manager.")).toBeInTheDocument()
  }
})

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

export const CheckingStatus = meta.story({
  args: {
    agents: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: {
        status: { ...readyStatus.codex, loggedIn: false },
        options: codexOptions,
        defaults: defaults.codex,
        checking: true
      }
    },
    onRetry: fn()
  },
  async play({ canvas, args, userEvent }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    // One check at a time: it waits for the one under way.
    const check = codex.getByRole("button", { name: "Checking…" })
    await expect(check).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(check)
    await expect(args.onRetry).not.toHaveBeenCalled()
  }
})
