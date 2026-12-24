import {
  type CheckerSettingsState,
  type CoordinatorClient,
  type CoordinatorMoveHost,
  IntegrationActionFailed,
  type IntegrationsState
} from "@kunkodo/client"
import {
  CheckerAgentChanged,
  type CheckerSettings,
  type CheckerSettingsChange,
  type Integration,
  InvalidConfigOption,
  StoreError,
  type Workstream
} from "@kunkodo/protocol"
import { Redacted } from "effect"
import { useState } from "react"
import { expect, fn, mocked, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import {
  claudeOptions,
  codexOptions,
  defaults,
  now,
  readyStatus,
  session,
  sessionId
} from "../test/fixtures.ts"
import { appStory, loadedApp, type AppParameters } from "../test/appStory.tsx"
import { type FakeCoordinatorOptions, holdReplies } from "../test/fakeCoordinator.ts"
import { ada, solo, team } from "../test/teamFixtures.ts"
import { workstreams } from "../test/workstreamFixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import type { IntegrationsSectionProps } from "../components/integrations/IntegrationsSection.tsx"
import { failingGitea, githubIntegration, rateLimitedGitea } from "../test/forgeFixtures.ts"
import { SettingsView, type SettingsViewProps } from "./SettingsPage.tsx"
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

// The Integrations section, alone below the agents: what the Coordinator
// answered, and token changes the story settles.
const listed: IntegrationsState = {
  status: "ready",
  snapshot: {
    integrations: [githubIntegration, failingGitea, rateLimitedGitea],
    hostsWithoutToken: [{ provider: "gitea", host: "git.other.test" }]
  }
}

const integrationsArgs = (
  fields: Partial<IntegrationsSectionProps> = {}
): { integrations: IntegrationsSectionProps } => ({
  integrations: {
    state: listed,
    pending: [],
    onSetToken: fn(async ({ provider, host }) => ({
      integration: { ...githubIntegration, provider, host, lastPolledAt: null }
    })),
    onRemoveToken: fn(async () => ({})),
    onReload: fn(),
    ...fields
  }
})

const integrationsRegion = (canvas: Pick<ReturnType<typeof within>, "getByRole">) =>
  within(canvas.getByRole("region", { name: "Integrations" }))

/**
 * Each host with a token: polling normally, failing and why, rate limited
 * until a time, with when it last polled and its rate limit left; and a host
 * whose items wait for a token.
 */
export const Integrations = meta.story({
  args: integrationsArgs(),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByRole("list", { name: "Hosts with a token" })
  }
})

Integrations.test(
  "says each host's status, and Add a token fills the host of one that waits",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    const [github, failing, limited] = within(
      region.getByRole("list", { name: "Hosts with a token" })
    ).getAllByRole("listitem")
    await expect(github).toHaveTextContent("Polling normally.")
    await expect(github).toHaveTextContent("4,890 requests left in its rate limit.")
    await expect(failing).toHaveTextContent("Failing: Gitea at git.example.com refused the token.")
    await expect(limited).toHaveTextContent(/Rate limited until/)
    await userEvent.click(region.getByRole("button", { name: "Add a token for git.other.test" }))
    await expect(region.getByRole("textbox", { name: "Host" })).toHaveValue("git.other.test")
    await expect(region.getByLabelText("Token")).toHaveFocus()
    // A Gitea's token needs its own scopes.
    await expect(region.getByLabelText("Token")).toHaveAccessibleDescription(/read:user/)
  }
)

/** No host has a token, and nothing waits for one. */
export const IntegrationsNone = meta.story({
  args: integrationsArgs({
    state: { status: "ready", snapshot: { integrations: [], hostsWithoutToken: [] } }
  }),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByText("No host has a token yet.")
  }
})

/** The integrations before the Coordinator answered. */
export const IntegrationsLoading = meta.story({
  args: integrationsArgs({ state: { status: "loading" } }),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByText("Loading the integrations…")
  }
})

/** The integrations could not be read: Retry asks again. */
export const IntegrationsReadFailed = meta.story({
  args: integrationsArgs({ state: { status: "failed" } }),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByText(/could not be read/)
  }
})

IntegrationsReadFailed.test(
  "Retry reads them again",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(integrationsRegion(canvas).getByRole("button", { name: "Retry" }))
    await expect(args.integrations!.onReload).toHaveBeenCalled()
  }
)

/** The Coordinator unreachable: nothing can be sent, and the section says why. */
export const IntegrationsUnavailable = meta.story({
  args: integrationsArgs({
    unavailable: "The Workstream Coordinator is unavailable."
  }),
  async play({ canvas }) {
    await expect(
      integrationsRegion(canvas).getByRole("button", { name: "Save token" })
    ).toHaveAttribute("aria-disabled", "true")
  }
})

/** A token that cannot be sent as typed: each field says why, and nothing is sent. */
export const TokenFieldProblems = meta.story({
  args: integrationsArgs(),
  async play({ canvas, userEvent }) {
    const region = integrationsRegion(canvas)
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "not a host")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await region.findByText("Paste the token.")
  }
})

TokenFieldProblems.test(
  "marks both fields, and sends nothing",
  noSnapshot,
  async ({ canvas, args }) => {
    const region = integrationsRegion(canvas)
    await expect(region.getByRole("textbox", { name: "Host" })).toHaveAccessibleDescription(
      /is not a host name/
    )
    await expect(region.getByLabelText("Token")).toHaveAttribute("aria-invalid", "true")
    await expect(args.integrations!.onSetToken).not.toHaveBeenCalled()
  }
)

const typeToken = async (
  canvas: Pick<ReturnType<typeof within>, "getByRole">,
  userEvent: {
    clear: (element: Element) => Promise<void>
    type: (element: Element, text: string) => Promise<void>
    click: (element: Element) => Promise<void>
  },
  host = "github.com"
) => {
  const region = integrationsRegion(canvas)
  const field = region.getByRole("textbox", { name: "Host" })
  await userEvent.clear(field)
  await userEvent.type(field, host)
  await userEvent.type(region.getByLabelText("Token"), "github_pat_example")
  await userEvent.click(region.getByRole("button", { name: "Save token" }))
}

/** A token being checked by the Coordinator with its forge. */
export const TokenSaving = meta.story({
  args: integrationsArgs({
    state: { status: "ready", snapshot: { integrations: [], hostsWithoutToken: [] } },
    pending: [{ provider: "github", host: "github.com", type: "set-token" }]
  }),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByRole("button", { name: "Checking the token…" })
  }
})

/** Settings whose list of integrations holds each token saved, as the Coordinator's would. */
function ListsTokensSaved(props: SettingsViewProps) {
  const integrations = props.integrations!
  const [state, setState] = useState(integrations.state)
  return (
    <SettingsView
      {...props}
      integrations={{
        ...integrations,
        state,
        onSetToken: async (input) => {
          const saved = await integrations.onSetToken(input)
          setState((current) => ({
            status: "ready",
            snapshot: {
              integrations: [...(current.snapshot?.integrations ?? []), saved.integration],
              hostsWithoutToken: current.snapshot?.hostsWithoutToken ?? []
            }
          }))
          return saved
        }
      }}
    />
  )
}

/** A token saved: the account it reads as, the host listed with it, and the field emptied. */
export const TokenSaved = meta.story({
  args: integrationsArgs({
    state: { status: "ready", snapshot: { integrations: [], hostsWithoutToken: [] } }
  }),
  render: (args) => <ListsTokensSaved {...args} />,
  async play({ canvas, userEvent }) {
    await typeToken(canvas, userEvent)
    const region = integrationsRegion(canvas)
    await region.findByText("Saved. Kunkodo reads github.com as engineer.")
    await region.findByRole("list", { name: "Hosts with a token" })
  }
})

TokenSaved.test(
  "sends the token once, redacted, with the provider the host gives, and empties the field",
  noSnapshot,
  async ({ canvas, args }) => {
    const sent = mocked(args.integrations!.onSetToken).mock.calls[0]![0]
    await expect(sent.provider).toBe("github")
    await expect(sent.host).toBe("github.com")
    await expect(Redacted.value(sent.token)).toBe("github_pat_example")
    await expect(String(sent.token)).not.toContain("github_pat_example")
    await expect(integrationsRegion(canvas).getByLabelText("Token")).toHaveValue("")
  }
)

/** A token the forge did not accept: nothing kept, and why. */
export const TokenRefused = meta.story({
  args: integrationsArgs({
    state: { status: "ready", snapshot: { integrations: [], hostsWithoutToken: [] } },
    onSetToken: fn(async () => {
      throw new IntegrationActionFailed({ outcome: "rejected", problem: "refused" })
    })
  }),
  async play({ canvas, userEvent }) {
    await typeToken(canvas, userEvent, "git.example.com")
    await integrationsRegion(canvas).findByText(/git.example.com did not accept the token/)
  }
})

/** No reply came: it is not known whether the token was kept, which is not a failure. */
export const TokenReplyUnconfirmed = meta.story({
  args: integrationsArgs({
    state: { status: "ready", snapshot: { integrations: [], hostsWithoutToken: [] } },
    onSetToken: fn(async () => {
      throw new IntegrationActionFailed({ outcome: "reply-unconfirmed" })
    })
  }),
  async play({ canvas, userEvent }) {
    await typeToken(canvas, userEvent)
    await integrationsRegion(canvas).findByText(
      /it is not known whether the token for github.com was saved/
    )
  }
})

TokenReplyUnconfirmed.test(
  "is not shown as an error, and keeps no token to send again",
  noSnapshot,
  async ({ canvas }) => {
    const region = integrationsRegion(canvas)
    await expect(region.queryByRole("alert")).toBeNull()
    await expect(region.queryByRole("button", { name: "Retry" })).toBeNull()
    await expect(region.getByLabelText("Token")).toHaveValue("")
  }
)

/** A host's token being removed. */
export const TokenRemoving = meta.story({
  args: integrationsArgs({
    pending: [{ provider: "github", host: "github.com", type: "remove-token" }]
  }),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByText("Removing…")
  }
})

Integrations.test(
  "Remove sends the host's key, and says so",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.click(region.getByRole("button", { name: "Remove the token for github.com" }))
    await expect(args.integrations!.onRemoveToken).toHaveBeenCalledWith({
      provider: "github",
      host: "github.com"
    })
    await region.findByText("The token for github.com was removed.")
  }
)

/** The whole app's Settings: a token saved through the Coordinator, and listed from its answer. */
export const IntegrationsInApp = meta.story({
  ...appStory,
  parameters: {
    app: {
      path: "/settings",
      client: () => ({
        coordinator: { hostsWithoutToken: [{ provider: "github", host: "github.com" }] }
      })
    } satisfies AppParameters
  },
  async play({ canvas }) {
    const region = within(
      await canvas.findByRole("region", { name: "Integrations" }, { timeout: 5000 })
    )
    const waiting = await region.findByRole("list", { name: "Hosts waiting for a token" })
    // The section is below the agents and the checker: brought into the snapshot.
    waiting.scrollIntoView({ block: "center" })
  }
})

IntegrationsInApp.test(
  "saves a token, and the list read again shows the host with it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await typeToken(canvas, userEvent)
    const region = integrationsRegion(canvas)
    const hosts = await region.findByRole("list", { name: "Hosts with a token" })
    await expect(hosts).toHaveTextContent("github.com")
    await expect(region.queryByRole("list", { name: "Hosts waiting for a token" })).toBeNull()
    await region.findByText("Saved. Kunkodo reads github.com as engineer.")
  }
)

Integrations.test(
  "a token typed for one host is emptied when the host is changed by hand",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByLabelText("Token"), "github_pat_example")
    await userEvent.type(region.getByRole("textbox", { name: "Host" }), "x")
    await expect(region.getByLabelText("Token")).toHaveValue("")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await region.findByText("Paste the token.")
    await expect(args.integrations!.onSetToken).not.toHaveBeenCalled()
  }
)

Integrations.test(
  "a token typed for one host is emptied when Add a token picks a waiting host",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByLabelText("Token"), "github_pat_example")
    await userEvent.click(region.getByRole("button", { name: "Add a token for git.other.test" }))
    await expect(region.getByLabelText("Token")).toHaveValue("")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await region.findByText("Paste the token.")
    await expect(args.integrations!.onSetToken).not.toHaveBeenCalled()
  }
)

/** The list as last read, after a read again failed: marked so, with Retry. */
export const IntegrationsRefreshFailed = meta.story({
  args: integrationsArgs({ state: { ...listed, status: "failed" } }),
  async play({ canvas }) {
    await integrationsRegion(canvas).findByText(/could not be read again/)
  }
})

/**
 * A token change with no reply while the list is read again: the change is
 * not known, the list is marked as last read, and nothing says it is current.
 */
export const TokenUnconfirmedWhileReading = meta.story({
  args: integrationsArgs({
    state: { status: "loading", snapshot: { integrations: [], hostsWithoutToken: [] } },
    onSetToken: fn(async () => {
      throw new IntegrationActionFailed({ outcome: "reply-unconfirmed" })
    })
  }),
  async play({ canvas, userEvent }) {
    await typeToken(canvas, userEvent)
    await integrationsRegion(canvas).findByText(/whether the token for github.com was saved/)
  }
})

TokenUnconfirmedWhileReading.test(
  "marks the list as last read, and never says it is current",
  noSnapshot,
  async ({ canvas }) => {
    const region = integrationsRegion(canvas)
    await expect(region.queryByText(/shows what it has now/)).toBeNull()
    await expect(region.queryByText("No host has a token yet.")).toBeNull()
    await expect(region.getByText("No host had a token at the last read.")).toBeVisible()
    await expect(region.getByText(/Reading the integrations again/)).toBeVisible()
  }
)

// Jira sites (evidence-pointers-jira 0013, 0014): a site's email and token,
// its cloudId when the site does not give it, and how its polling goes.

const jiraSite: Integration = {
  provider: "jira",
  host: "acme.atlassian.net",
  login: "Ana Engineer",
  status: { type: "ok" },
  lastPolledAt: now - 45_000,
  rateLimitRemaining: null
}

const catchingUpSite: Integration = {
  provider: "jira",
  host: "jira.example.com",
  login: "Ana Engineer",
  status: {
    type: "failing",
    reason:
      "Catching up: 4 items at jira.example.com that failed before are read again a few each round",
    catchingUp: { items: 4 }
  },
  lastPolledAt: now - 90_000,
  rateLimitRemaining: null
}

const noneListed: IntegrationsState = {
  status: "ready",
  snapshot: { integrations: [], hostsWithoutToken: [] }
}

/** Types a Jira site's host, email and token, and the cloudId when given, then saves. */
const typeJiraToken = async (
  canvas: Pick<ReturnType<typeof within>, "getByRole">,
  userEvent: {
    clear: (element: Element) => Promise<void>
    type: (element: Element, text: string) => Promise<void>
    click: (element: Element) => Promise<void>
  },
  { host = "acme.atlassian.net", cloudId }: { host?: string; cloudId?: string } = {}
) => {
  const region = integrationsRegion(canvas)
  const field = region.getByRole("textbox", { name: "Host" })
  await userEvent.clear(field)
  await userEvent.type(field, host)
  // A host that does not say its provider is chosen to be a Jira site.
  const choice = region.queryByRole("radio", { name: "A Jira site" })
  if (choice !== null) await userEvent.click(choice)
  await userEvent.type(region.getByRole("textbox", { name: "Email" }), "ana@example.com")
  if (cloudId !== undefined)
    await userEvent.type(region.getByRole("textbox", { name: "cloudId (optional)" }), cloudId)
  await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
  await userEvent.click(region.getByRole("button", { name: "Save token" }))
}

/**
 * Jira sites with a token: one polling normally, and one catching up on
 * issues that failed before, said as polling rather than as a failure.
 */
export const JiraSites = meta.story({
  args: integrationsArgs({
    state: {
      status: "ready",
      snapshot: { integrations: [jiraSite, catchingUpSite], hostsWithoutToken: [] }
    }
  }),
  async play({ canvas }) {
    const list = await integrationsRegion(canvas).findByRole("list", {
      name: "Hosts with a token"
    })
    list.scrollIntoView({ block: "center" })
  }
})

JiraSites.test(
  "says a site catching up in the Coordinator's words, not as failing",
  noSnapshot,
  async ({ canvas }) => {
    const [site, catching] = within(
      integrationsRegion(canvas).getByRole("list", { name: "Hosts with a token" })
    ).getAllByRole("listitem")
    await expect(site).toHaveTextContent("Jira")
    await expect(site).toHaveTextContent("as Ana Engineer")
    await expect(catching).toHaveTextContent(
      "Catching up: 4 items at jira.example.com that failed before are read again a few each round."
    )
    await expect(catching).not.toHaveTextContent("Failing")
    // Neither the email nor the cloudId is ever listed.
    await expect(site).not.toHaveTextContent("@")
  }
)

/** A site under atlassian.net: Jira's, with the email, the optional cloudId and Jira's help. */
export const JiraSiteForm = meta.story({
  args: integrationsArgs({ state: noneListed }),
  async play({ canvas, userEvent }) {
    const region = integrationsRegion(canvas)
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "acme.atlassian.net")
    const email = await region.findByRole("textbox", { name: "Email" })
    email.scrollIntoView({ block: "center" })
  }
})

JiraSiteForm.test(
  "offers no choice of provider, and asks for Jira's scopes",
  noSnapshot,
  async ({ canvas }) => {
    const region = integrationsRegion(canvas)
    await expect(region.queryByRole("radio", { name: "A Gitea" })).toBeNull()
    await expect(region.getByLabelText("API token")).toHaveAccessibleDescription(/read:jira-work/)
    await expect(region.getByRole("textbox", { name: "Host" })).toHaveAccessibleDescription(
      /under atlassian.net is Jira's/
    )
  }
)

JiraSiteForm.test(
  "needs the email, and sends nothing without it",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveAccessibleDescription(
      /Enter the email of the token's Atlassian account/
    )
    await expect(args.integrations!.onSetToken).not.toHaveBeenCalled()
  }
)

/** Another host: the engineer says whether it is a Gitea or a Jira site. */
export const JiraSiteChosen = meta.story({
  args: integrationsArgs({ state: noneListed }),
  async play({ canvas, userEvent }) {
    const region = integrationsRegion(canvas)
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "jira.example.com")
    await userEvent.click(region.getByRole("radio", { name: "A Jira site" }))
    const email = await region.findByRole("textbox", { name: "Email" })
    email.scrollIntoView({ block: "center" })
  }
})

JiraSiteChosen.test(
  "sends the email and token, no cloudId when none is given, and clears the email once saved",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await typeJiraToken(canvas, userEvent, { host: "jira.example.com" })
    const region = integrationsRegion(canvas)
    await region.findByText(/Saved. Kunkodo reads jira.example.com as/)
    const sent = mocked(args.integrations!.onSetToken).mock.calls[0]![0]
    await expect(sent.provider).toBe("jira")
    await expect(sent.host).toBe("jira.example.com")
    await expect(sent.email).toBe("ana@example.com")
    await expect("cloudId" in sent).toBe(false)
    await expect(Redacted.value(sent.token)).toBe("ATATT3xFfGF0example")
    await expect(region.getByLabelText("API token")).toHaveValue("")
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("")
  }
)

JiraSiteChosen.test(
  "changing what the host is empties the token typed for the other",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
    await userEvent.click(region.getByRole("radio", { name: "A Gitea" }))
    await expect(region.getByLabelText("Token")).toHaveValue("")
    await expect(region.queryByRole("textbox", { name: "Email" })).toBeNull()
  }
)

/**
 * The site would not give its cloudId: nothing was kept, the cloudId field
 * asks for it, and the email stays for the next try; the token is pasted
 * again, as it was never kept.
 */
export const JiraCloudIdNeeded = meta.story({
  args: integrationsArgs({
    state: noneListed,
    onSetToken: fn(async () => {
      throw new IntegrationActionFailed({ outcome: "rejected", problem: "cloud_id_needed" })
    })
  }),
  async play({ canvas, userEvent }) {
    await typeJiraToken(canvas, userEvent)
    const region = integrationsRegion(canvas)
    await region.findByText(/could not read the cloudId of acme.atlassian.net/)
    region.getByRole("textbox", { name: "cloudId (optional)" }).scrollIntoView({ block: "center" })
  }
})

JiraCloudIdNeeded.test(
  "marks the cloudId field, and sends it with the next save",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const region = integrationsRegion(canvas)
    const cloudId = region.getByRole("textbox", { name: "cloudId (optional)" })
    await expect(cloudId).toHaveAttribute("aria-invalid", "true")
    await expect(cloudId).toHaveFocus()
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("ana@example.com")
    await expect(region.getByLabelText("API token")).toHaveValue("")
    await userEvent.type(cloudId, "b4d6c1e2-0f3a-4c5d-8e9f-001122334455")
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await waitFor(() => expect(args.integrations!.onSetToken).toHaveBeenCalledTimes(2))
    const sent = mocked(args.integrations!.onSetToken).mock.calls[1]![0]
    await expect(sent.cloudId).toBe("b4d6c1e2-0f3a-4c5d-8e9f-001122334455")
  }
)

/** The host has a token as another provider already: nothing was kept, and why. */
export const JiraOtherProvider = meta.story({
  args: integrationsArgs({
    onSetToken: fn(async () => {
      throw new IntegrationActionFailed({ outcome: "rejected", problem: "other_provider" })
    })
  }),
  async play({ canvas, userEvent }) {
    const region = integrationsRegion(canvas)
    await typeJiraToken(canvas, userEvent, { host: "git.example.com" })
    const refusal = await region.findByText(/already has a token as another kind of host/)
    refusal.scrollIntoView({ block: "center" })
  }
})

/** A Jira site's token being checked: no other change for that host until it is answered. */
export const JiraTokenSaving = meta.story({
  args: integrationsArgs({
    state: {
      status: "ready",
      snapshot: { integrations: [jiraSite, catchingUpSite], hostsWithoutToken: [] }
    },
    pending: [{ provider: "jira", host: "jira.example.com", type: "set-token" }]
  }),
  async play({ canvas }) {
    const saving = await integrationsRegion(canvas).findByText("Saving…")
    saving.scrollIntoView({ block: "center" })
  }
})

JiraTokenSaving.test(
  "holds a change of the same host as another provider",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "jira.example.com")
    // Listed as a Jira site, whose token is being checked: as a Gitea it waits too.
    await userEvent.click(region.getByRole("radio", { name: "A Gitea" }))
    await expect(region.getByLabelText("Token")).toBeVisible()
    await expect(region.getByRole("button", { name: "Checking the token…" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
)

JiraSites.test(
  "reads a host as it is listed however it is typed",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "jira.example.com:443")
    await expect(region.getByRole("radio", { name: "A Jira site" })).toBeChecked()
    await expect(region.getByRole("textbox", { name: "Email" })).toBeVisible()
  }
)

JiraSiteForm.test(
  "starts afresh for another site: no email, cloudId or token of the last",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByRole("textbox", { name: "Email" }), "ana@example.com")
    await userEvent.type(
      region.getByRole("textbox", { name: "cloudId (optional)" }),
      "b4d6c1e2-0f3a-4c5d-8e9f-001122334455"
    )
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "beta.atlassian.net")
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("")
    await expect(region.getByRole("textbox", { name: "cloudId (optional)" })).toHaveValue("")
    await expect(region.getByLabelText("API token")).toHaveValue("")
  }
)

JiraSiteForm.test(
  "starts afresh for a waiting site picked with Add a token",
  {
    ...noSnapshot,
    args: integrationsArgs({
      state: {
        status: "ready",
        snapshot: {
          integrations: [],
          hostsWithoutToken: [{ provider: "jira", host: "beta.atlassian.net" }]
        }
      }
    })
  },
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByRole("textbox", { name: "Email" }), "ana@example.com")
    await userEvent.type(region.getByRole("textbox", { name: "cloudId (optional)" }), "acme-1")
    await userEvent.click(
      region.getByRole("button", { name: "Add a token for beta.atlassian.net" })
    )
    await expect(region.getByRole("textbox", { name: "Host" })).toHaveValue("beta.atlassian.net")
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("")
    await expect(region.getByRole("textbox", { name: "cloudId (optional)" })).toHaveValue("")
  }
)

/** Each call's answer, settled by the test: a save held while the engineer goes on. */
const heldSaves = (onSetToken: IntegrationsSectionProps["onSetToken"]) => {
  const calls: Array<{
    readonly resolve: (answer: { integration: Integration }) => void
    readonly reject: (cause: unknown) => void
  }> = []
  mocked(onSetToken).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        calls.push({ resolve, reject })
      })
  )
  return calls
}

/** Saves site A's token and, while its answer is held, types site B's credentials. */
const typeAThenB = async (
  canvas: Pick<ReturnType<typeof within>, "getByRole">,
  userEvent: {
    clear: (element: Element) => Promise<void>
    type: (element: Element, text: string) => Promise<void>
    click: (element: Element) => Promise<void>
  }
) => {
  await typeJiraToken(canvas, userEvent)
  const region = integrationsRegion(canvas)
  const host = region.getByRole("textbox", { name: "Host" })
  await userEvent.clear(host)
  await userEvent.type(host, "beta.atlassian.net")
  await userEvent.type(region.getByRole("textbox", { name: "Email" }), "bo@example.com")
  await userEvent.type(region.getByRole("textbox", { name: "cloudId (optional)" }), "beta-1")
  await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0beta")
  return region
}

JiraSiteForm.test(
  "an earlier site's answer leaves the next site's credentials as typed",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const calls = heldSaves(args.integrations!.onSetToken)
    const region = await typeAThenB(canvas, userEvent)
    calls[0]!.resolve({ integration: { ...jiraSite } })
    await region.findByText("Saved. Kunkodo reads acme.atlassian.net as Ana Engineer.")
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("bo@example.com")
    await expect(region.getByRole("textbox", { name: "cloudId (optional)" })).toHaveValue("beta-1")
    await expect(region.getByLabelText("API token")).toHaveValue("ATATT3xFfGF0beta")
  }
)

JiraSiteForm.test(
  "an earlier site's cloudId refusal neither marks nor takes the next site's form",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const calls = heldSaves(args.integrations!.onSetToken)
    const region = await typeAThenB(canvas, userEvent)
    const tokenField = region.getByLabelText("API token")
    calls[0]!.reject(
      new IntegrationActionFailed({ outcome: "rejected", problem: "cloud_id_needed" })
    )
    await region.findByText(/could not read the cloudId of acme.atlassian.net/)
    const cloudId = region.getByRole("textbox", { name: "cloudId (optional)" })
    await expect(cloudId).not.toHaveAttribute("aria-invalid", "true")
    await expect(cloudId).not.toHaveFocus()
    await expect(tokenField).toHaveFocus()
    await expect(cloudId).toHaveValue("beta-1")
  }
)

IntegrationsInApp.test(
  "keeps a site's provider once its credentials are typed, whatever the list read again says",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        path: "/settings",
        client: () => ({
          coordinator: {
            integrations: [catchingUpSite],
            hostsWithoutToken: [{ provider: "github", host: "github.com" }]
          }
        })
      } satisfies AppParameters
    }
  },
  async ({ canvas, loaded, userEvent }) => {
    const region = within(
      await canvas.findByRole("region", { name: "Integrations" }, { timeout: 5000 })
    )
    await region.findByRole("list", { name: "Hosts with a token" })
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "jira.example.com")
    await userEvent.type(region.getByRole("textbox", { name: "Email" }), "ana@example.com")
    // The list read again no longer has the site: what was typed stays Jira's.
    const coordinator = loadedApp(loaded).client.coordinator
    await coordinator.removeForgeToken({ provider: "jira", host: "jira.example.com" })
    await waitFor(() =>
      expect(region.queryByRole("list", { name: "Hosts with a token" })).toBeNull()
    )
    await expect(region.getByRole("radio", { name: "A Jira site" })).toBeChecked()
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await region.findByText(/Saved. Kunkodo reads jira.example.com as/)
    await expect(coordinator.integrations.getSnapshot().snapshot?.integrations).toMatchObject([
      { provider: "jira", host: "jira.example.com" }
    ])
  }
)

JiraSiteChosen.test(
  "drops what was typed when the provider changes and changes back",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const region = integrationsRegion(canvas)
    await userEvent.type(region.getByRole("textbox", { name: "Email" }), "ana@example.com")
    await userEvent.type(region.getByRole("textbox", { name: "cloudId (optional)" }), "old-1")
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0example")
    await userEvent.click(region.getByRole("radio", { name: "A Gitea" }))
    await userEvent.click(region.getByRole("radio", { name: "A Jira site" }))
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("")
    await expect(region.getByRole("textbox", { name: "cloudId (optional)" })).toHaveValue("")
    await expect(region.getByLabelText("API token")).toHaveValue("")
  }
)

JiraSiteForm.test(
  "drops what was typed, and its problems, when the host changes and changes back",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    const region = integrationsRegion(canvas)
    const cloudId = region.getByRole("textbox", { name: "cloudId (optional)" })
    await userEvent.type(cloudId, "not a cloud id")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await expect(cloudId).toHaveAttribute("aria-invalid", "true")
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "beta.atlassian.net")
    await userEvent.clear(host)
    await userEvent.type(host, "acme.atlassian.net")
    const again = region.getByRole("textbox", { name: "cloudId (optional)" })
    await expect(again).toHaveValue("")
    await expect(again).not.toHaveAttribute("aria-invalid", "true")
    await expect(region.getByRole("textbox", { name: "Email" })).not.toHaveAttribute(
      "aria-invalid",
      "true"
    )
    await expect(args.integrations!.onSetToken).not.toHaveBeenCalled()
  }
)

type CoordinatorService = typeof CoordinatorClient.Service

const heldToken = holdReplies(["SetForgeToken"])
let tokenCalls: Array<Record<string, unknown>> = []
const recordHeldTokens = (rpc: CoordinatorService): Partial<CoordinatorService> => {
  tokenCalls = []
  const held = heldToken.intercept(rpc)
  return {
    SetForgeToken: ((input, options) => {
      tokenCalls.push({ ...input })
      return held.SetForgeToken!(input, options)
    }) as CoordinatorService["SetForgeToken"]
  }
}

IntegrationsInApp.test(
  "a reply that comes after leaving Settings changes nothing typed since",
  {
    ...noSnapshot,
    parameters: {
      ...noSnapshot.parameters,
      app: {
        path: "/settings",
        client: () => ({
          coordinator: {
            hostsWithoutToken: [{ provider: "github", host: "github.com" }],
            intercept: recordHeldTokens
          }
        })
      } satisfies AppParameters
    }
  },
  async ({ canvas, userEvent }) => {
    await typeJiraToken(canvas, userEvent, { host: "b.atlassian.net" })
    await waitFor(() => expect(tokenCalls).toHaveLength(1))
    // Away and back: a new form.
    const pages = within(canvas.getByRole("navigation", { name: "Pages" }))
    await userEvent.click(pages.getByRole("link", { name: /Projects/ }))
    await userEvent.click(await pages.findByRole("link", { name: /Settings/ }))
    const region = within(
      await canvas.findByRole("region", { name: "Integrations" }, { timeout: 5000 })
    )
    const host = region.getByRole("textbox", { name: "Host" })
    await userEvent.clear(host)
    await userEvent.type(host, "c.atlassian.net")
    await userEvent.type(region.getByRole("textbox", { name: "Email" }), "cy@example.com")
    const cloudId = region.getByRole("textbox", { name: "cloudId (optional)" })
    await userEvent.type(cloudId, "c-cloud")
    await userEvent.type(region.getByLabelText("API token"), "ATATT3xFfGF0c")
    heldToken.release()
    await region.findByText(/Saved. Kunkodo reads b.atlassian.net as/)
    await expect(cloudId).toHaveValue("c-cloud")
    await expect(region.getByRole("textbox", { name: "Email" })).toHaveValue("cy@example.com")
    await userEvent.click(region.getByRole("button", { name: "Save token" }))
    await waitFor(() => expect(tokenCalls).toHaveLength(2))
    await expect(tokenCalls[1]).toMatchObject({
      host: "c.atlassian.net",
      email: "cy@example.com",
      cloudId: "c-cloud"
    })
  }
)

const teamRegion = (canvas: Pick<ReturnType<typeof within>, "findByRole">, name: string) =>
  canvas.findByRole("region", { name }, { timeout: 5000 })

const moved = {
  joinCoordinator: fn<CoordinatorMoveHost["joinCoordinator"]>(),
  leaveCoordinator: fn<CoordinatorMoveHost["leaveCoordinator"]>(),
  localWorkstreams: fn<CoordinatorMoveHost["localWorkstreams"]>(),
  importWorkstream: fn<CoordinatorMoveHost["importWorkstream"]>()
}
const inATeam = (coordinator: FakeCoordinatorOptions = {}) =>
  ({
    path: "/settings",
    client: () => ({
      sessions: [session(1, { title: "Build the store" })],
      coordinator: {
        team: { ...team, invitations: [] },
        workstreams: [workstreams[1]!],
        ...coordinator
      }
    }),
    host: [undefined, { coordinatorMove: moved }]
  }) satisfies AppParameters

/** The whole app's Settings on a machine in a team: its Coordinator, and who uses it. */
export const TeamInApp = meta.story({
  ...appStory,
  parameters: { app: inATeam() },
  async play({ canvas }) {
    const section = await teamRegion(canvas, "Coordinator")
    await within(section).findByDisplayValue("Ada Lovelace")
    section.scrollIntoView({ block: "start" })
  }
})

TeamInApp.test(
  "renames the engineer, and the members show the new name",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const section = within(await teamRegion(canvas, "Coordinator"))
    const field = section.getByRole("textbox", { name: "Your name" })
    await userEvent.clear(field)
    await userEvent.type(field, "Ada King")
    await userEvent.click(section.getByRole("button", { name: "Save" }))
    await section.findByText("Saved.")
    const members = within(await teamRegion(canvas, "Members and machines"))
    await members.findByText("Ada King")
    // Typed again after it was saved: a draft of its own, that nothing takes back.
    await userEvent.type(field, " L")
    await expect(field).toHaveValue("Ada King L")
  }
)

TeamInApp.test(
  "invites a person with a code shown once, and withdraws it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const members = within(await teamRegion(canvas, "Members and machines"))
    await userEvent.click(members.getByRole("button", { name: "Invite a person…" }))
    await userEvent.type(members.getByRole("textbox", { name: "Their name" }), "Barbara Liskov")
    await userEvent.click(members.getByRole("button", { name: "Make a code" }))
    await members.findByText("q3Zt0vN8yX1mKf7LwR2uBg")
    // Elsewhere and back: the code went with the form, and the invitation stays.
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    const again = within(await teamRegion(canvas, "Members and machines"))
    const withdraw = await again.findByRole("button", {
      name: "Withdraw the invitation for Barbara Liskov"
    })
    await expect(again.queryByText("q3Zt0vN8yX1mKf7LwR2uBg")).toBeNull()
    await userEvent.click(withdraw)
    await waitFor(() => expect(again.queryByText("Barbara Liskov")).toBeNull())
  }
)

TeamInApp.test(
  "revokes a machine, and gates what an admin alone can do by the role as it changes",
  noSnapshot,
  async ({ canvas, loaded, userEvent }) => {
    const members = within(await teamRegion(canvas, "Members and machines"))
    await userEvent.click(members.getByRole("button", { name: "Revoke the machine grace-macbook" }))
    await userEvent.click(members.getByRole("button", { name: "Revoke grace-macbook" }))
    await members.findByText("No enrolled machine")
    // Another admin makes this one a member: what only an admin does goes at once.
    loadedApp(loaded).coordinator.append({ type: "member", member: { ...ada, role: "member" } })
    await waitFor(() => expect(members.queryByRole("button", { name: /Revoke|Invite/ })).toBeNull())
    await expect(members.getByText(/Only an admin can invite/)).toBeVisible()
  }
)

TeamInApp.test(
  "imports what was chosen, one after another, and says what did not move",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const [core, packaging, inbox] = workstreams
    mocked(moved.localWorkstreams).mockResolvedValue({
      status: "done",
      value: { workstreams: [core!, packaging!, inbox!] }
    })
    const first = Promise.withResolvers<Awaited<ReturnType<typeof moved.importWorkstream>>>()
    mocked(moved.importWorkstream).mockReturnValueOnce(first.promise)
    const section = within(await teamRegion(canvas, "Import workstreams"))
    await userEvent.click(section.getByRole("button", { name: "Show this machine's workstreams" }))
    // The team has this one: it is not offered.
    await expect(await section.findByRole("checkbox", { name: /Desktop packaging/ })).toBeDisabled()
    await userEvent.click(section.getByRole("checkbox", { name: /Workstream Coordinator core/ }))
    await userEvent.click(section.getByRole("checkbox", { name: /Inbox and checker/ }))
    await userEvent.click(section.getByRole("button", { name: "Import 2 workstreams" }))
    await expect(moved.importWorkstream).toHaveBeenCalledOnce()
    // Left meanwhile: it goes on, and is there on coming back.
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    mocked(moved.importWorkstream).mockResolvedValueOnce({ status: "unconfirmed" })
    first.resolve({
      status: "done",
      value: {
        workstreamId: core!.id,
        cursor: 9,
        sessions: [{ sessionId: sessionId(1), follows: [], events: 2 }],
        workflows: []
      }
    })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    const again = within(await teamRegion(canvas, "Import workstreams"))
    const left = await again.findByRole("list", { name: "What did not move" })
    await expect(left).toHaveTextContent(/Build the store.*2 earlier events stay/)
    // Without an answer, Retry asks for the very same transfer. One that does
    // not get through leaves the first as unknown as it was.
    mocked(moved.importWorkstream).mockResolvedValueOnce({
      status: "refused",
      reason: "manager_unavailable"
    })
    await userEvent.click(await again.findByRole("button", { name: "Retry" }))
    await again.findByText(/Agent Manager did not answer, so it is still not known/)
    mocked(moved.importWorkstream).mockResolvedValueOnce({
      status: "refused",
      reason: "session_attached",
      attachedTo: "Release train"
    })
    await userEvent.click(again.getByRole("button", { name: "Retry" }))
    await again.findByText(/One of its sessions is in “Release train”/)
    const [, sent, unsent, retried] = mocked(moved.importWorkstream).mock.calls
    await expect(unsent).toEqual(sent)
    await expect(retried).toEqual(sent)
  }
)

TeamInApp.test(
  "keeps why a join failed when the page is left, and never the code",
  {
    ...noSnapshot,
    parameters: { ...noSnapshot.parameters, app: { ...inATeam({ team: solo }) } }
  },
  async ({ canvas, userEvent }) => {
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof moved.joinCoordinator>>>()
    mocked(moved.joinCoordinator).mockReturnValueOnce(answer.promise)
    const section = within(await teamRegion(canvas, "Coordinator"))
    // Nothing to import into while on this machine's own.
    await expect(canvas.queryByRole("region", { name: "Import workstreams" })).toBeNull()
    await userEvent.click(section.getByRole("button", { name: "Join a team Coordinator…" }))
    await userEvent.type(section.getByRole("textbox", { name: "Address" }), "https://team.example")
    await userEvent.type(section.getByRole("textbox", { name: "Code" }), "q3Zt0vN8yX1mKf7LwR2uBg")
    await userEvent.click(section.getByRole("button", { name: "Join" }))
    await userEvent.click(canvas.getByRole("link", { name: "Projects" }))
    await canvas.findByRole("heading", { name: "Projects", level: 1 })
    answer.resolve({ status: "unconfirmed" })
    await userEvent.click(canvas.getByRole("link", { name: "Settings" }))
    const again = within(await teamRegion(canvas, "Coordinator"))
    await again.findByText(/not known whether this machine was enrolled/)
    await userEvent.click(again.getByRole("button", { name: "Join a team Coordinator…" }))
    await expect(again.getByRole("textbox", { name: "Address" })).toHaveValue(
      "https://team.example"
    )
    await expect(again.getByRole("textbox", { name: "Code" })).toHaveValue("")
  }
)

TeamInApp.test(
  "starts no other import while one has no answer, until it is given up",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const [core, , inbox] = workstreams
    mocked(moved.localWorkstreams).mockResolvedValue({
      status: "done",
      value: { workstreams: [core!, inbox!] }
    })
    mocked(moved.importWorkstream).mockResolvedValue({ status: "unconfirmed" })
    const section = within(await teamRegion(canvas, "Import workstreams"))
    await userEvent.click(section.getByRole("button", { name: "Show this machine's workstreams" }))
    await userEvent.click(await section.findByRole("checkbox", { name: /Coordinator core/ }))
    await userEvent.click(section.getByRole("checkbox", { name: /Inbox and checker/ }))
    await userEvent.click(section.getByRole("button", { name: "Import 2 workstreams" }))
    await section.findByRole("button", { name: "Retry" })
    await userEvent.click(section.getByRole("button", { name: "Import 1 workstream" }))
    // The receipt that Retry asks for is still the machine's one.
    await expect(moved.importWorkstream).toHaveBeenCalledOnce()
    await expect(section.getAllByRole("button", { name: "Retry" })).toHaveLength(1)
    await userEvent.click(section.getByRole("button", { name: "Go on without its answer" }))
    await userEvent.click(await section.findByRole("button", { name: "Import 2 workstreams" }))
    await waitFor(() => expect(moved.importWorkstream).toHaveBeenCalledTimes(2))
  }
)

TeamInApp.test(
  "keeps an import without an answer when the list read again does not have it",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const [core, , inbox] = workstreams
    const listing = (rows: ReadonlyArray<Workstream>) =>
      mocked(moved.localWorkstreams).mockResolvedValueOnce({
        status: "done",
        value: { workstreams: rows }
      })
    listing([core!, inbox!])
    mocked(moved.importWorkstream).mockResolvedValueOnce({ status: "unconfirmed" })
    const section = within(await teamRegion(canvas, "Import workstreams"))
    await userEvent.click(section.getByRole("button", { name: "Show this machine's workstreams" }))
    await userEvent.click(await section.findByRole("checkbox", { name: /Coordinator core/ }))
    await userEvent.click(section.getByRole("button", { name: "Import 1 workstream" }))
    await section.findByRole("button", { name: "Retry" })
    listing([inbox!])
    await userEvent.click(section.getByRole("button", { name: "Read them again" }))
    await waitFor(() =>
      expect(section.queryByRole("checkbox", { name: /Coordinator core/ })).toBeNull()
    )
    await expect(section.getByText("Workstream Coordinator core")).toBeVisible()
    mocked(moved.importWorkstream).mockResolvedValueOnce({
      status: "refused",
      reason: "workstream_not_found"
    })
    await userEvent.click(section.getByRole("button", { name: "Retry" }))
    await section.findByText(/no longer has the workstream/)
    const [sent, retried] = mocked(moved.importWorkstream).mock.calls
    await expect(retried).toEqual(sent)
    // Answered, so the others can go.
    await userEvent.click(section.getByRole("checkbox", { name: /Inbox and checker/ }))
    await expect(section.getByRole("button", { name: "Import 1 workstream" })).toBeEnabled()
  }
)
