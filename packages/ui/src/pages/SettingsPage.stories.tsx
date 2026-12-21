import type { CheckerSettingsState } from "@kunkodo/client"
import {
  CheckerAgentChanged,
  type CheckerSettings,
  type CheckerSettingsChange,
  InvalidConfigOption,
  StoreError
} from "@kunkodo/protocol"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { claudeOptions, codexOptions, defaults, readyStatus } from "../test/fixtures.ts"
import { appStory, type AppParameters } from "../test/appStory.tsx"
import { noSnapshot } from "../test/storyTest.ts"
import { SettingsView } from "./SettingsPage.tsx"
import { findOption } from "../test/options.ts"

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

/** Both agents' defaults at rest, each saved and nothing to save. */
export const Defaults = meta.story({})

Defaults.test(
  "marks loosening modes and the standard one in the list",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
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
)

Defaults.test(
  "Save waits for a change, and a change is marked until it is saved",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    // Disabled, and still focusable.
    await expect(codex.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await userEvent.click(codex.getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await findOption(canvasElement, /^Auto/))
    await expect(codex.getByRole("alert")).toHaveTextContent("Auto loosens permissions")
    // Marked until it is saved.
    await expect(codex.getByText("Not saved yet.")).toBeInTheDocument()
  }
)

/** Codex's default changed to a loosening mode, and saved. */
export const Saved = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    await userEvent.click(codex.getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await findOption(canvasElement, /^Auto/))
    await userEvent.click(codex.getByRole("button", { name: "Save" }))
    await codex.findByText("Saved.")
  }
})

Saved.test(
  "sends the mode chosen, and is no longer marked unsaved",
  noSnapshot,
  async ({ canvas, args }) => {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    await expect(args.onSetDefaultMode).toHaveBeenCalledWith("codex", "auto")
    // And then says so.
    await expect(codex.getByText("Saved.")).toBeInTheDocument()
    await expect(codex.queryByText("Not saved yet.")).toBeNull()
  }
)

/** Claude's default being saved: the choice locked until the answer. */
export const LockedWhileSaving = meta.story({
  args: { onSetDefaultMode: fn(() => new Promise<never>(() => {})) },
  async play({ canvas, canvasElement, userEvent }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await findOption(canvasElement, /^Accept edits/))
    await userEvent.click(claude.getByRole("button", { name: "Save" }))
    await expect(claude.getByRole("button", { name: "Saving…" })).toBeInTheDocument()
    // What is shown is what was sent: it cannot be changed before the answer.
    await expect(claude.getByRole("combobox", { name: "Default mode" })).toBeDisabled()
  }
})

/** A saved default that loosens permissions, with its warning. */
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

/** Claude's default refused by the agent, by the mode's name. */
export const Refused = meta.story({
  args: {
    onSetDefaultMode: fn(async (_agent, mode) => {
      throw new InvalidConfigOption({ configId: "mode", value: mode })
    })
  },
  async play({ canvas, canvasElement, userEvent }) {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await findOption(canvasElement, /Accept edits/))
    await userEvent.click(claude.getByRole("button", { name: "Save" }))
    await claude.findByText(/does not accept/)
  }
})

Refused.test(
  "names the mode refused, and choosing another clears it",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const claude = within(canvas.getByRole("region", { name: "Claude" }))
    // The mode's name, not its id.
    await expect(claude.getAllByRole("alert").at(-1)).toHaveTextContent(
      'The agent does not accept the mode "Accept edits".'
    )
    // About that value only: another clears it.
    await userEvent.click(claude.getByRole("combobox", { name: "Default mode" }))
    await userEvent.click(await findOption(canvasElement, /^Plan/))
    await expect(claude.queryByText(/does not accept/)).toBeNull()
  }
)

/** An agent too old and another not installed, each with its warning. */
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

/** The defaults before they are read. */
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

/** Codex's default could not be read: Unavailable, with Retry. */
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
  async play({ canvas }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    // Not "Loading…" forever.
    await expect(codex.getByRole("combobox", { name: "Default mode" })).toHaveTextContent(
      "Unavailable"
    )
  }
})

ReadFailed.test(
  "Retry reads the agent's default again",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    // Not a dead end.
    await userEvent.click(codex.getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledWith("codex")
  }
)

/** Not connected to the Agent Manager: nothing can be saved. */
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

/** Codex's status could not be checked. */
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

/** Codex logged out, with a status check under way. */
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
  async play({ canvas }) {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    await expect(codex.getByRole("button", { name: "Checking…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

CheckingStatus.test(
  "waits for the check under way",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const codex = within(canvas.getByRole("region", { name: "Codex" }))
    // One check at a time: it waits for the one under way.
    await userEvent.click(codex.getByRole("button", { name: "Checking…" }))
    await expect(args.onRetry).not.toHaveBeenCalled()
  }
)

const checkerSaved = (settings: CheckerSettings): CheckerSettingsState => ({
  read: "idle",
  settings
})

const checkerArgs = (state: CheckerSettingsState) => ({
  checker: { state, onSave: fn(async () => {}), onRetry: fn(), onReload: fn() }
})

/** The checker off, as it is until the engineer turns it on, with what it costs. */
export const CheckerOff = meta.story({
  args: checkerArgs(checkerSaved({ enabled: false, rules: "" })),
  async play({ canvas }) {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await expect(
      checker.getByRole("checkbox", { name: "Check turns that write decisions" })
    ).not.toBeChecked()
  }
})

CheckerOff.test(
  "Save sends only the fields changed, and the model follows the agent chosen",
  noSnapshot,
  async ({ args, canvas, canvasElement, userEvent }) => {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await expect(checker.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(checker.getByRole("combobox", { name: "Model" })).toBeDisabled()
    await userEvent.click(
      checker.getByRole("checkbox", { name: "Check turns that write decisions" })
    )
    await userEvent.click(checker.getByRole("combobox", { name: "Agent" }))
    await userEvent.click(await findOption(canvasElement, "Codex"))
    await userEvent.click(checker.getByRole("combobox", { name: "Model" }))
    await userEvent.click(await findOption(canvasElement, "GPT-5.5 mini"))
    await expect(checker.getByText("Not saved yet.")).toBeVisible()
    await userEvent.click(checker.getByRole("button", { name: "Save" }))
    await expect(args.checker!.onSave).toHaveBeenCalledWith({
      idempotencyKey: expect.any(String),
      change: { enabled: true, agent: "codex", model: "gpt-5.5-mini" }
    })
  }
)

/** On, on Codex with a model of its own, and rules in the engineer's words. */
export const CheckerOn = meta.story({
  args: checkerArgs(
    checkerSaved({
      enabled: true,
      agent: "codex",
      model: "gpt-5.5-codex",
      rules: "A decision that changes the store needs a migration in the diff."
    })
  ),
  async play({ canvas }) {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await expect(checker.getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "GPT-5.5 Codex"
    )
  }
})

/** Its settings not read yet. */
export const CheckerLoading = meta.story({
  args: checkerArgs({ read: "loading" }),
  async play({ canvas }) {
    await canvas.findByText("Loading the checker's settings…")
  }
})

/** Its settings could not be read: why, and Retry. */
export const CheckerReadFailed = meta.story({
  args: checkerArgs({
    read: "failed",
    readError: new StoreError({ message: "The settings file is locked." })
  }),
  async play({ canvas }) {
    await canvas.findByText(/The checker's settings could not be read/)
  }
})

CheckerReadFailed.test(
  "Retry reads them again",
  noSnapshot,
  async ({ args, canvas, userEvent }) => {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await userEvent.click(checker.getByRole("button", { name: "Retry" }))
    await expect(args.checker!.onReload).toHaveBeenCalledOnce()
  }
)

const save = { idempotencyKey: "save-1", change: { enabled: true } }

/** A save under way: the controls locked, the last saved settings shown. */
export const CheckerSaving = meta.story({
  args: checkerArgs({
    read: "idle",
    settings: { enabled: false, rules: "" },
    save: { input: save, status: "saving" }
  }),
  async play({ canvas }) {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await expect(checker.getByRole("button", { name: "Saving…" })).toBeInTheDocument()
  }
})

/** A save whose reply did not come: not known to be saved, with Retry. */
export const CheckerUnconfirmed = meta.story({
  args: checkerArgs({
    read: "idle",
    settings: { enabled: false, rules: "" },
    save: { input: save, status: "sent-but-unconfirmed", cause: new Error("timed out") }
  }),
  async play({ canvas }) {
    await canvas.findByText(/not known whether it was saved/)
  }
})

CheckerUnconfirmed.test(
  "says only that it is not known, even with an edit made since",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await userEvent.type(checker.getByRole("textbox", { name: "Rules (optional)" }), "More.")
    await expect(checker.queryByText("Not saved yet.")).toBeNull()
    await expect(checker.getByText(/not known whether it was saved/)).toBeVisible()
  }
)

CheckerUnconfirmed.test(
  "Retry sends that save again, by its key",
  noSnapshot,
  async ({ args, canvas, userEvent }) => {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await userEvent.click(checker.getByRole("button", { name: "Retry" }))
    await expect(args.checker!.onRetry).toHaveBeenCalledWith("save-1")
  }
)

/** A save the Agent Manager refused: why, with Retry. */
export const CheckerRefused = meta.story({
  args: checkerArgs({
    read: "idle",
    settings: { enabled: false, rules: "" },
    save: {
      input: { idempotencyKey: "save-2", change: { model: "gpt-9" } },
      status: "failed",
      cause: new InvalidConfigOption({ configId: "model", value: "gpt-9" })
    }
  }),
  async play({ canvas }) {
    await canvas.findByText(/Not saved: The agent does not accept the model/)
  }
})

/** A model refused because another client changed the checker's agent: choose again. */
export const CheckerModelRefused = meta.story({
  args: checkerArgs({
    read: "idle",
    settings: { enabled: true, agent: "codex", rules: "" },
    save: {
      input: { idempotencyKey: "save-3", change: { model: "opus", expectedAgent: "claude" } },
      status: "failed",
      cause: new CheckerAgentChanged({ agent: "codex" })
    }
  }),
  async play({ canvas }) {
    await canvas.findByText(/Choose a model again/)
  }
})

/** The engineer's save, confirmed. */
export const CheckerSaved = meta.story({
  args: checkerArgs({
    read: "idle",
    settings: { enabled: true, rules: "" },
    save: { input: save, status: "confirmed", settings: { enabled: true, rules: "" } }
  }),
  async play({ canvas }) {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await expect(checker.getByText("Saved.")).toBeVisible()
  }
})

/** The whole app's Settings: the checker read from the Agent Manager, and saved to it. */
export const CheckerInApp = meta.story({
  ...appStory,
  parameters: { app: { path: "/settings" } satisfies AppParameters },
  async play({ canvas }) {
    const checker = within(
      await canvas.findByRole("region", { name: "Checker" }, { timeout: 5000 })
    )
    await waitFor(() =>
      expect(
        checker.getByRole("checkbox", { name: "Check turns that write decisions" })
      ).toBeEnabled()
    )
  }
})

CheckerInApp.test(
  "saves the fields changed, and then shows them as saved",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const checker = within(canvas.getByRole("region", { name: "Checker" }))
    await userEvent.click(
      checker.getByRole("checkbox", { name: "Check turns that write decisions" })
    )
    await userEvent.type(checker.getByRole("textbox", { name: "Rules (optional)" }), "Cite tests.")
    await userEvent.click(checker.getByRole("button", { name: "Save" }))
    await checker.findByText("Saved.")
    await expect(
      checker.getByRole("checkbox", { name: "Check turns that write decisions" })
    ).toBeChecked()
    await expect(checker.getByRole("textbox", { name: "Rules (optional)" })).toHaveValue(
      "Cite tests."
    )
    await expect(checker.queryByText("Not saved yet.")).toBeNull()
  }
)

const reads = fn(async (): Promise<CheckerSettings> => ({ enabled: true, rules: "From disk." }))

CheckerInApp.test(
  "reads the settings again on coming back, and keeps the edits made",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: { path: "/settings", client: () => ({ checker: { read: reads } }) }
    }
  },
  async ({ canvas, userEvent }) => {
    const checker = () => within(canvas.getByRole("region", { name: "Checker" }))
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1))
    await userEvent.type(checker().getByRole("textbox", { name: "Rules (optional)" }), " Mine.")
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await canvas.findByRole("region", { name: "Checker" })
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
    await expect(checker().getByRole("textbox", { name: "Rules (optional)" })).toHaveValue(
      "From disk. Mine."
    )
  }
)

// The agent the Agent Manager has for the checker: another client changes it.
let switchedTo: "claude" | "codex" = "claude"
const switching = fn(async (): Promise<CheckerSettings> => ({
  enabled: true,
  agent: switchedTo,
  rules: ""
}))

CheckerInApp.test(
  "drops a model chosen for an agent that was changed elsewhere, and says so",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: { path: "/settings", client: () => ({ checker: { read: switching } }) }
    }
  },
  async ({ canvas, canvasElement, userEvent }) => {
    const checker = () => within(canvas.getByRole("region", { name: "Checker" }))
    await waitFor(() => expect(checker().getByRole("combobox", { name: "Model" })).toBeEnabled())
    await userEvent.click(checker().getByRole("combobox", { name: "Model" }))
    await userEvent.click(await findOption(canvasElement, "Opus"))
    // Another client moves the checker to Codex.
    switchedTo = "codex"
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await checker().findByText(/the model you chose for Claude was dropped/)
    await expect(checker().getByRole("combobox", { name: "Agent" })).toHaveTextContent("Codex")
    await expect(checker().getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "The checked session's model"
    )
    await expect(checker().getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    // Back on Claude, the model dropped stays dropped.
    switchedTo = "claude"
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    await waitFor(() =>
      expect(checker().getByRole("combobox", { name: "Agent" })).toHaveTextContent("Claude")
    )
    await expect(checker().getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "The checked session's model"
    )
    await expect(checker().getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
)

const saves = fn(async (change: CheckerSettingsChange): Promise<CheckerSettings> => {
  if (change.expectedAgent !== undefined && change.expectedAgent !== switchedTo)
    throw new CheckerAgentChanged({ agent: switchedTo })
  return {
    enabled: true,
    agent: switchedTo,
    rules: "",
    ...(change.model ? { model: change.model } : {})
  }
})

CheckerInApp.test(
  "Save sends a model with the agent it was chosen for, and a refusal says to choose again",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        path: "/settings",
        client: () => ({ checker: { read: switching, save: saves } })
      }
    }
  },
  async ({ canvas, canvasElement, userEvent }) => {
    const checker = () => within(canvas.getByRole("region", { name: "Checker" }))
    await waitFor(() => expect(checker().getByRole("combobox", { name: "Model" })).toBeEnabled())
    await userEvent.click(checker().getByRole("combobox", { name: "Model" }))
    await userEvent.click(await findOption(canvasElement, "Opus"))
    // Another client moves the checker to Codex before the save.
    switchedTo = "codex"
    await userEvent.click(checker().getByRole("button", { name: "Save" }))
    await expect(saves).toHaveBeenCalledWith({ model: "opus", expectedAgent: "claude" })
    await expect(await checker().findByRole("alert")).toHaveTextContent(
      "The checker's agent was changed elsewhere. Choose a model again."
    )
    switchedTo = "claude"
  }
)
