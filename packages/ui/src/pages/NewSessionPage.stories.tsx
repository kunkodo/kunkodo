import { AgentCliMissing } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { workstream } from "../test/fakeCoordinator.ts"
import { claudeOptions, codexOptions, defaults, project, readyStatus } from "../test/fixtures.ts"
import { noSnapshot } from "../test/storyTest.ts"
import { type AgentChoices, NewSessionView } from "./NewSessionPage.tsx"
import { findOption } from "../test/options.ts"

/** The workstreams to choose from while the Coordinator is connected. */
const connected = {
  list: [
    workstream(1, { title: "Workstream Coordinator core" }),
    workstream(2, { title: "Desktop packaging", stage: "backlog" })
  ],
  ready: true
}

const meta = preview.meta({
  component: NewSessionView,
  parameters: { layout: "fullscreen" },
  args: {
    project: project(1, { name: "kunkodo", path: "/Users/engineer/code/kunkodo" }),
    ready: true,
    choices: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }
    },
    workstreams: connected,
    onCreate: fn(async () => {})
  }
})

/** What the form sends with its first prompt: in a new workstream unless a story chooses. */
const sent = (text: string, choice: object = { type: "new" }) => ({
  prompt: [{ type: "text", text }],
  idempotencyKey: expect.any(String),
  workstream: choice
})

/** What a Claude session in its defaults sends, before its first prompt. */
const claudeDefaults = { agent: "claude", checkout: "worktree", mode: "default" }

/** Types the first prompt, which every session starts with (decision 0005). */
const typePrompt = async (
  canvas: { getByRole: (role: string, options: { name: string }) => HTMLElement },
  userEvent: { type: (element: HTMLElement, text: string) => Promise<void> },
  text: string
) => userEvent.type(canvas.getByRole("textbox", { name: "First prompt" }), text)

const codexReady = { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }

const loggedOut = (agent: "claude" | "codex"): AgentChoices => ({
  status: { ...readyStatus[agent], loggedIn: false } as AgentChoices["status"],
  options: agent === "claude" ? claudeOptions : codexOptions,
  defaults: defaults[agent]
})
const ready = (agent: "claude" | "codex"): AgentChoices => ({
  status: readyStatus[agent],
  options: agent === "claude" ? claudeOptions : codexOptions,
  defaults: defaults[agent]
})

/** The form, with buttons that log each agent in or out, as status reads would show. */
function Logins(
  props: React.ComponentProps<typeof NewSessionView> & {
    readonly initially: { readonly claude: boolean; readonly codex: boolean }
  }
) {
  const { initially, ...form } = props
  const [loggedIn, setLoggedIn] = useState(initially)
  return (
    <>
      <NewSessionView
        {...form}
        choices={{
          claude: loggedIn.claude ? ready("claude") : loggedOut("claude"),
          codex: loggedIn.codex ? ready("codex") : loggedOut("codex")
        }}
      />
      {(["claude", "codex"] as const).map((agent) => (
        <button
          key={agent}
          type="button"
          onClick={() => setLoggedIn((before) => ({ ...before, [agent]: !before[agent] }))}
        >
          Toggle {agent}
        </button>
      ))}
    </>
  )
}

/** Claude chosen, in its default mode and model, ready to start. */
export const Claude = meta.story({})

Claude.test(
  "starts with the defaults shown and keeps focus on Start",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.getByRole("radiogroup", { name: "Agent" })).toBeInTheDocument()
    await expect(canvas.getByRole("radiogroup", { name: "Checkout" })).toBeInTheDocument()
    // The default is shown, and sent: a default changed elsewhere meanwhile
    // cannot change the mode of this session.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Ask")
    // Claude Code does not say which model that is: the engineer's settings can choose it.
    await expect(canvas.getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "Default (your settings)"
    )
    // A new workstream unless the engineer chooses otherwise.
    await expect(canvas.getByRole("radio", { name: /A new workstream/ })).toBeChecked()
    await typePrompt(canvas, userEvent, "Add the workstream page")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "claude",
        checkout: "worktree",
        mode: "default",
        firstPrompt: sent("Add the workstream page")
      },
      expect.any(Function)
    )
    // Kept while the session starts.
    await expect(canvas.getByRole("button", { name: /Start/ })).toHaveFocus()
  }
)

/** Claude with a loosening mode, another model, the shared checkout and a first prompt. */
export const LooseningModeChosen = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await userEvent.click(await findOption(canvasElement, /^Plan/))
    await userEvent.click(canvas.getByRole("combobox", { name: "Model" }))
    await userEvent.click(await findOption(canvasElement, "Opus"))
    await userEvent.click(canvas.getByRole("radio", { name: /The project's checkout/ }))
    await typePrompt(canvas, userEvent, "Spike the parser")
  }
})

LooseningModeChosen.test(
  "sends every choice made",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent("Plan loosens permissions")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "claude",
        checkout: "shared",
        model: "opus",
        mode: "plan",
        firstPrompt: sent("Spike the parser")
      },
      expect.any(Function)
    )
  }
)

LooseningModeChosen.test(
  "keeps each agent's choices when switching between them",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Workspace")
    await userEvent.click(canvas.getByRole("radio", { name: /Claude/ }))
    await expect(canvas.getByRole("combobox", { name: "Model" })).toHaveTextContent("Opus")
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Plan")
  }
)

/** Codex chosen, in its default mode and model. */
export const Codex = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
  }
})

Codex.test(
  "starts a Codex session in its default mode",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Workspace")
    await typePrompt(canvas, userEvent, "Review the branch")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "codex",
        checkout: "worktree",
        mode: "workspace",
        firstPrompt: sent("Review the branch")
      },
      expect.any(Function)
    )
  }
)

Codex.test(
  "names the default model and offers it once",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body)
    const model = canvas.getByRole("combobox", { name: "Model" })
    // Which model the default is, and its own description.
    await expect(model).toHaveTextContent("Default (GPT-5.5 Codex)")
    await expect(canvas.getByText("For most coding work.")).toBeInTheDocument()
    await userEvent.click(model)
    await expect(await page.findByRole("option", { name: "Default (GPT-5.5 Codex)" })).toBeVisible()
    // Offered once: as the default, not again under its own name.
    await expect(page.queryByRole("option", { name: "GPT-5.5 Codex" })).toBeNull()
    await userEvent.click(await findOption(canvasElement, "GPT-5.5 mini"))
    // Not the default's description once another model is chosen.
    await expect(canvas.queryByText("For most coding work.")).toBeNull()
  }
)

Codex.test(
  "a chosen agent that logs out stays chosen, and starts once back in",
  {
    ...noSnapshot,
    render: (args) => <Logins {...args} initially={{ claude: true, codex: true }} />
  },
  async ({ canvas, canvasElement, args, userEvent }) => {
    const codex = canvas.getByRole("radio", { name: /Codex/ })
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await userEvent.click(await findOption(canvasElement, /^Read only/))
    // Codex logs out: it stays chosen, shown unable, and Start says why.
    await userEvent.click(canvas.getByRole("button", { name: "Toggle codex" }))
    await expect(codex).toBeChecked()
    await expect(codex).toHaveAttribute("aria-disabled", "true")
    const start = canvas.getByRole("button", { name: "Start Codex session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(start).toHaveAccessibleDescription(/Codex is not logged in/)
    await userEvent.click(start)
    await expect(args.onCreate).not.toHaveBeenCalled()
    // And back in: still Codex, as the engineer left it.
    await userEvent.click(canvas.getByRole("button", { name: "Toggle codex" }))
    await expect(codex).toBeChecked()
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Read only")
    await typePrompt(canvas, userEvent, "Review")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      { agent: "codex", checkout: "worktree", mode: "read-only", firstPrompt: sent("Review") },
      expect.any(Function)
    )
  }
)

/** Codex chosen, its default a loosening mode, with the warning. */
export const LooseningDefault = meta.story({
  args: {
    choices: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: {
        status: readyStatus.codex,
        options: codexOptions,
        defaults: { mode: "full-access", standardMode: "workspace" }
      }
    }
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("alert")).toHaveTextContent("Full access loosens permissions")
  }
})

/** Codex chosen, after neither agent could be asked for its models. */
export const FallbackModels = meta.story({
  args: {
    choices: {
      claude: {
        status: readyStatus.claude,
        options: {
          ...claudeOptions,
          modelsFrom: "fallback",
          models: [
            { id: "sonnet", name: "sonnet" },
            { id: "opus", name: "opus" },
            { id: "haiku", name: "haiku" }
          ]
        },
        defaults: defaults.claude
      },
      codex: {
        status: readyStatus.codex,
        options: { ...codexOptions, modelsFrom: "fallback", models: [] },
        defaults: defaults.codex
      }
    }
  },
  async play({ canvas, userEvent }) {
    await expect(
      canvas.getByText(
        "Claude could not be asked for its models. These are the names it is known to take."
      )
    ).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(
      canvas.getByText(
        "Codex could not be asked for its models, so only its default can be chosen."
      )
    ).toBeInTheDocument()
  }
})

/** Claude chosen while it is asked for its models: nothing can start yet. */
export const AskingForModels = meta.story({
  args: {
    choices: {
      claude: { status: readyStatus.claude, defaults: defaults.claude },
      codex: {}
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByText("Asking Claude for its models…")).toBeInTheDocument()
    await expect(canvas.getByRole("combobox", { name: "Model" })).toBeDisabled()
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

AskingForModels.test(
  "cannot start until a loosening default's warning can be shown",
  {
    ...noSnapshot,
    args: {
      choices: {
        claude: {
          status: readyStatus.claude,
          defaults: { mode: "bypassPermissions", standardMode: "default" }
        },
        codex: {}
      }
    }
  },
  async ({ canvas, args, userEvent }) => {
    // Whether the default loosens permissions comes with the models: until
    // then the engineer cannot be warned, so the session cannot start.
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByText(/Waiting for Claude's modes/)).toBeInTheDocument()
    await userEvent.click(start)
    await expect(args.onCreate).not.toHaveBeenCalled()
  }
)

/** Claude's modes and models could not be read: Unavailable, with Retry. */
export const OptionsUnknown = meta.story({
  args: {
    choices: {
      claude: {
        status: readyStatus.claude,
        optionsError: { _tag: "AgentError", agent: "claude", message: "No answer." },
        defaults: defaults.claude
      },
      codex: {}
    },
    onRetry: fn()
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Claude's modes and models could not be read: No answer."
    )
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    // Not "Loading…" forever.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Unavailable")
  }
})

OptionsUnknown.test(
  "Retry asks the agent again",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    // Not a dead end.
    await userEvent.click(within(canvas.getByRole("alert")).getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledWith("claude")
  }
)

/** Codex not installed: it cannot be chosen, and the form says what to do. */
export const AgentMissing = meta.story({
  args: {
    choices: {
      claude: { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude },
      codex: {
        status: { found: false, requiredVersion: "0.177.4", loggedIn: false },
        options: { ...codexOptions, modelsFrom: "fallback", models: [] },
        defaults: defaults.codex
      }
    },
    onCheckAgain: fn()
  },
  async play({ canvas, userEvent }) {
    await typePrompt(canvas, userEvent, "Fix the build")
    const codex = canvas.getByRole("radio", { name: /Codex/ })
    await expect(codex).toHaveAccessibleName(/Not installed/)
    // It cannot start a session, so it cannot be chosen; the form says what to do.
    await expect(codex).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Codex is not installed. Install version 0.177.4 or later, then check again."
    )
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

AgentMissing.test("Check again checks once", noSnapshot, async ({ canvas, args, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
  await expect(args.onCheckAgain).toHaveBeenCalledOnce()
})

/** Claude logged out: the form starts on Codex, the agent that can start. */
export const OnlyCodexReady = meta.story({
  args: {
    choices: {
      claude: {
        status: { ...readyStatus.claude, loggedIn: false },
        options: { ...claudeOptions, modelsFrom: "fallback", models: [] },
        defaults: defaults.claude
      },
      codex: { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }
    }
  }
})

OnlyCodexReady.test(
  "starts on the agent that can start, and starts it",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    // The form starts on the agent that can start.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    await typePrompt(canvas, userEvent, "Fix the build")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "codex",
        checkout: "worktree",
        mode: "workspace",
        firstPrompt: sent("Fix the build")
      },
      expect.any(Function)
    )
  }
)

OnlyCodexReady.test(
  "does not move when another agent becomes ready",
  {
    ...noSnapshot,
    render: (args) => <Logins {...args} initially={{ claude: false, codex: true }} />
  },
  async ({ canvas, userEvent }) => {
    // Preselected once: the agent known to be ready.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    // Claude logs in: the form does not move, touched or not.
    await userEvent.click(canvas.getByRole("button", { name: "Toggle claude" }))
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    await expect(canvas.getByRole("radio", { name: /Claude/ })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
)

OnlyCodexReady.test(
  "prefers an agent known to be ready to one not checked yet",
  {
    ...noSnapshot,
    args: {
      choices: { claude: { options: claudeOptions, defaults: defaults.claude }, codex: codexReady }
    }
  },
  async ({ canvas }) => {
    // Claude's status is not known yet; Codex is known to be ready.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
  }
)

/** Claude too old and Codex not installed: nothing can start, and Start says why. */
export const NoAgentReady = meta.story({
  args: {
    choices: {
      claude: {
        status: {
          found: true,
          path: "/usr/local/bin/claude",
          version: "2.1.1",
          requiredVersion: "2.1.326",
          loggedIn: true
        },
        options: claudeOptions,
        defaults: defaults.claude
      },
      codex: {
        status: { found: false, requiredVersion: "0.177.4", loggedIn: false },
        options: codexOptions,
        defaults: defaults.codex
      }
    }
  },
  async play({ canvas }) {
    const start = canvas.getByRole("button", { name: /Start/ })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(start).toHaveAccessibleDescription(
      "Claude 2.1.1 is too old. Update it to version 2.1.326 or later, then check again."
    )
  }
})

NoAgentReady.test("Start does nothing", noSnapshot, async ({ canvas, args, userEvent }) => {
  await userEvent.click(canvas.getByRole("button", { name: /Start/ }))
  await expect(args.onCreate).not.toHaveBeenCalled()
})

/** Start refused by the Agent Manager, which found Claude missing after all. */
export const StartRefused = meta.story({
  args: {
    // The status read says Claude is ready; the Agent Manager checks afresh.
    onCreate: fn(async () => {
      throw new AgentCliMissing({ agent: "claude", requiredVersion: "2.1.326" })
    })
  },
  async play({ canvas, userEvent }) {
    await typePrompt(canvas, userEvent, "Fix the build")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await canvas.findByRole("alert")
  }
})

StartRefused.test(
  "says why, and choosing another agent clears the refusal",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Claude is not installed. Install version 2.1.326 or later, then check again."
    )
    // The refusal was about Claude; another choice clears it.
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.queryByRole("alert")).toBeNull()
  }
)

/** A session starting: the form locked until the answer. */
export const LockedWhileStarting = meta.story({
  args: { onCreate: fn(() => new Promise<never>(() => {})) },
  async play({ canvas, userEvent }) {
    await typePrompt(canvas, userEvent, "Fix the build")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(canvas.getByRole("button", { name: "Starting…" })).toBeInTheDocument()
    // What was sent cannot be changed meanwhile: a change would not apply.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("combobox", { name: "Model" })).toBeDisabled()
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toBeDisabled()
    await expect(canvas.getByRole("radio", { name: /The project's checkout/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("textbox", { name: "First prompt" })).toHaveAttribute("readonly")
    await expect(canvas.getByRole("radio", { name: /None/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

/** Claude's mode list open. */
export const ModeListOpen = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await page.findByRole("option", { name: /^Plan/ })
  }
})

ModeListOpen.test(
  "marks the modes that loosen permissions, before one is chosen",
  noSnapshot,
  async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body)
    await expect(page.getByRole("option", { name: /^Plan/ })).toHaveTextContent(
      "loosens permissions"
    )
    await expect(page.getByRole("option", { name: /^Full access/ })).toHaveTextContent(
      "loosens permissions"
    )
    await expect(page.getByRole("option", { name: /^Ask/ })).not.toHaveTextContent("loosens")
  }
)

/** Not connected to the Agent Manager: nothing can start. */
export const NotConnected = meta.story({
  args: { unavailable: "Not connected to the Agent Manager." },
  async play({ canvas }) {
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(start).toHaveAccessibleDescription("Not connected to the Agent Manager.")
  }
})

/** The agents' defaults not read yet: the mode is Loading…. */
export const DefaultsUnknown = meta.story({
  args: {
    choices: {
      claude: { status: readyStatus.claude, options: claudeOptions },
      codex: { status: readyStatus.codex, options: codexOptions }
    }
  },
  async play({ canvas }) {
    // Never the first mode in the list: the default, once it is read.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Loading…")
    // Which the engineer has not seen, so the session cannot start yet.
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

DefaultsUnknown.test(
  "cannot start before the default mode is read",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).not.toHaveBeenCalled()
  }
)

/** Claude's default mode could not be read: nothing can start, with Retry. */
export const DefaultModeUnknown = meta.story({
  args: {
    choices: {
      claude: {
        status: readyStatus.claude,
        options: claudeOptions,
        defaultsError: { _tag: "StoreError", message: "disk full" }
      },
      codex: {}
    },
    onRetry: fn()
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Unavailable")
    await expect(
      canvas.getByText("Claude's mode is not known, so a session cannot be started.")
    ).toBeInTheDocument()
  }
})

DefaultModeUnknown.test(
  "Retry reads the default again",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getAllByRole("button", { name: "Retry" })[0]!)
    await expect(args.onRetry).toHaveBeenCalledWith("claude")
  }
)

/** Claude chosen though its status could not be checked, with why. */
export const StatusUnknown = meta.story({
  args: {
    choices: {
      claude: {
        statusError: {
          _tag: "AgentError",
          agent: "claude",
          message: "Could not check Claude Code."
        },
        options: claudeOptions,
        defaults: defaults.claude
      },
      codex: { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }
    }
  },
  async play({ canvas, userEvent }) {
    const claude = canvas.getByRole("radio", { name: /Claude/ })
    await expect(claude).toHaveAccessibleName(/Could not be checked/)
    // Codex is known to be ready, so the form starts there; Claude may still be chosen.
    await userEvent.click(claude)
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Claude could not be checked: Could not check Claude Code."
    )
  }
})

/** No such project: nothing to start a session in. */
export const NoSuchProject = meta.story({ args: { project: undefined } })

/** The form in the main area beside the sidebar in the smallest window. */
export const Narrow = meta.story({
  decorators: [
    (Story) => (
      // The main area beside the sidebar in the smallest window.
      <div className="w-[460px]">
        <Story />
      </div>
    )
  ]
})

Narrow.test(
  "loosening marks wrap whole in the mode list",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await page.findByRole("option", { name: /^Accept edits/ })
    // Every mark is whole: wrapped where it must be, never cut.
    for (const option of page.getAllByRole("option")) {
      await expect(option.scrollWidth).toBeLessThanOrEqual(option.clientWidth)
      const mark = within(option).queryByText("loosens permissions")
      if (mark !== null)
        await expect(mark.getBoundingClientRect().right).toBeLessThanOrEqual(
          option.getBoundingClientRect().right
        )
    }
    await userEvent.keyboard("{Escape}")
  }
)

Narrow.test(
  "model labels clear the checkmark",
  noSnapshot,
  async ({ canvas, canvasElement, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body)
    const model = canvas.getByRole("combobox", { name: "Model" })
    // The value shown whole in the select…
    const value = model.querySelector<HTMLElement>("[data-slot=select-value]")!
    await expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth)
    await userEvent.click(model)
    await page.findAllByRole("option", { name: /^Default/ })
    // …and each choice clear of the checkmark beside it.
    for (const option of page.getAllByRole("option")) {
      const text = option.firstElementChild!.getBoundingClientRect()
      await expect(text.right).toBeLessThanOrEqual(option.getBoundingClientRect().right - 24)
    }
    await userEvent.keyboard("{Escape}")
  }
)

Claude.test(
  "names the new workstream when the engineer does",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.type(
      canvas.getByRole("textbox", { name: "Workstream title (optional)" }),
      "  Parser spike  "
    )
    await typePrompt(canvas, userEvent, "Spike the parser")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        ...claudeDefaults,
        firstPrompt: sent("Spike the parser", { type: "new", title: "Parser spike" })
      },
      expect.any(Function)
    )
  }
)

/** The picker under the existing-workstream radio, before a workstream is picked. */
export const ExistingWorkstreamUnpicked = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /An existing workstream/ }))
    await typePrompt(canvas, userEvent, "Fix the build")
  }
})

ExistingWorkstreamUnpicked.test(
  "tabs from the radio to its picker and requires a selection to start",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAccessibleDescription(
      "Choose the workstream to start in, or a new one, or none."
    )
    const existing = canvas.getByRole("radio", { name: /An existing workstream/ })
    const none = canvas.getByRole("radio", { name: /None/ })
    const picker = canvas.getByRole("combobox", { name: "Workstream to start in" })
    await expect(existing.getBoundingClientRect().bottom).toBeLessThan(
      picker.getBoundingClientRect().top
    )
    await expect(picker.getBoundingClientRect().bottom).toBeLessThan(
      none.getBoundingClientRect().top
    )
    await userEvent.click(existing)
    await userEvent.tab()
    await expect(picker).toHaveFocus()
    await userEvent.keyboard("{ArrowDown}")
    await expect(picker).toHaveAttribute("aria-expanded", "true")
    await expect(existing).toHaveAttribute("aria-checked", "true")
  }
)

/** An existing workstream picked, by its title and stage. */
export const ExistingWorkstreamChosen = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /An existing workstream/ }))
    await userEvent.click(canvas.getByRole("combobox", { name: "Workstream to start in" }))
    await userEvent.click(await findOption(canvasElement, "Desktop packaging (Backlog)"))
    await typePrompt(canvas, userEvent, "Package for Linux")
  }
})

ExistingWorkstreamChosen.test(
  "starts the session in the workstream picked",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        ...claudeDefaults,
        firstPrompt: sent("Package for Linux", {
          type: "existing",
          workstreamId: workstream(2).id
        })
      },
      expect.any(Function)
    )
  }
)

/** No workstream: the session starts in none, and can be added to one later. */
export const NoWorkstream = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /None/ }))
  }
})

NoWorkstream.test("sends none", noSnapshot, async ({ canvas, args, userEvent }) => {
  await typePrompt(canvas, userEvent, "Try something")
  await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
  await expect(args.onCreate).toHaveBeenCalledWith(
    { ...claudeDefaults, firstPrompt: sent("Try something", { type: "none" }) },
    expect.any(Function)
  )
})

/**
 * Not connected to the Coordinator, with the workstreams the cache last read:
 * no existing workstream can be chosen, a new one stays the default and says
 * the session may start without it, and None works (0016, 0027).
 */
export const WorkstreamsUnavailable = meta.story({
  args: {
    workstreams: {
      ...connected,
      ready: false,
      unavailable: "The Workstream Coordinator is unavailable."
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("radio", { name: /An existing workstream/ })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    await expect(canvas.getByRole("radio", { name: /A new workstream/ })).toBeChecked()
  }
})

WorkstreamsUnavailable.test(
  "says why, and still starts in a new workstream or none",
  noSnapshot,
  async ({ canvas, args, userEvent }) => {
    await expect(
      canvas.getByRole("radio", { name: /An existing workstream/ })
    ).toHaveAccessibleName(/Not while Kunkodo is not connected to the Workstream Coordinator/)
    await expect(canvas.getByRole("radio", { name: /A new workstream/ })).toHaveAccessibleName(
      /the session starts without a workstream; you can add it to one from its page later/
    )
    await typePrompt(canvas, userEvent, "Try something")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenLastCalledWith(
      { ...claudeDefaults, firstPrompt: sent("Try something") },
      expect.any(Function)
    )
  }
)

/** The form as the engineer left it, with a button that drops the Coordinator, as the page would. */
function Dropping(props: React.ComponentProps<typeof NewSessionView>) {
  const [offline, setOffline] = useState(false)
  return (
    <>
      <NewSessionView
        {...props}
        workstreams={
          offline
            ? { ...connected, unavailable: "The Workstream Coordinator is unavailable." }
            : connected
        }
      />
      <button type="button" onClick={() => setOffline(true)}>
        Drop the Coordinator
      </button>
    </>
  )
}

/**
 * An existing workstream chosen, then the Coordinator went: the choice stays,
 * and Start waits and says why, until the engineer chooses otherwise or it is
 * back.
 */
export const ExistingChosenWhenCoordinatorWent = meta.story({
  render: (args) => <Dropping {...args} />,
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /An existing workstream/ }))
    const picker = canvas.getByRole("combobox", { name: "Workstream to start in" })
    await userEvent.click(picker)
    await userEvent.click(await findOption(picker, "Workstream Coordinator core (Active)"))
    await typePrompt(canvas, userEvent, "Keep going")
    await userEvent.click(canvas.getByRole("button", { name: "Drop the Coordinator" }))
  }
})

ExistingChosenWhenCoordinatorWent.test(
  "keeps the choice, and waits to start until another is made",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("radio", { name: /An existing workstream/ })).toBeChecked()
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(start).toHaveAccessibleDescription(
      /cannot start in an existing workstream\. Choose a new one or none/
    )
    await userEvent.click(canvas.getByRole("radio", { name: /None/ }))
    await expect(start).not.toHaveAttribute("aria-disabled", "true")
  }
)

/** On a team's Coordinator: teammates will read the session's transcript, said by its workstream. */
export const TeammatesWillRead = meta.story({
  args: { workstreams: { ...connected, sharing: true } },
  async play({ canvas }) {
    const note = await canvas.findByText(/Your teammates will be able to read/)
    note.scrollIntoView({ block: "center" })
  }
})

TeammatesWillRead.test(
  "says nothing of it for a session in no workstream",
  noSnapshot,
  async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("radio", { name: /^None/ }))
    await expect(canvas.queryByText(/teammates/)).toBeNull()
  }
)

/** This machine's own Coordinator away: whether anyone else uses it is not known. */
export const TeammatesNotKnown = meta.story({
  args: {
    workstreams: {
      ...connected,
      ready: false,
      unavailable: "The Workstream Coordinator is unavailable.",
      sharing: "unknown"
    }
  },
  async play({ canvas }) {
    const note = await canvas.findByText(/If teammates use this Workstream Coordinator/)
    note.scrollIntoView({ block: "center" })
  }
})
