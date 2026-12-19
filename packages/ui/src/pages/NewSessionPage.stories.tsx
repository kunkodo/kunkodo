import { AgentCliMissing } from "@kunkodo/protocol"
import { useState } from "react"
import { expect, fn, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { claudeOptions, codexOptions, defaults, project, readyStatus } from "../test/fixtures.ts"
import { type AgentChoices, NewSessionView } from "./NewSessionPage.tsx"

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
    onCreate: fn(async () => {})
  }
})

export const Claude = meta.story({
  async play({ canvas, args, userEvent }) {
    await expect(canvas.getByRole("radiogroup", { name: "Agent" })).toBeInTheDocument()
    await expect(canvas.getByRole("radiogroup", { name: "Checkout" })).toBeInTheDocument()
    // The default is shown, and sent: a default changed elsewhere meanwhile
    // cannot change the mode of this session.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Ask")
    // Claude Code does not say which model that is: the engineer's settings can choose it.
    await expect(canvas.getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "Default (your Claude settings)"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "claude",
        checkout: "worktree",
        mode: "default"
      },
      expect.any(Function)
    )
    // Kept while the session starts.
    await expect(canvas.getByRole("button", { name: /Start/ })).toHaveFocus()
  }
})

export const ChoosingALooseningMode = meta.story({
  async play({ canvas, canvasElement, args, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await userEvent.click(await page.findByRole("option", { name: /^Plan/ }))
    await expect(canvas.getByRole("alert")).toHaveTextContent("Plan loosens permissions")
    await userEvent.click(canvas.getByRole("combobox", { name: "Model" }))
    await userEvent.click(await page.findByRole("option", { name: "Opus" }))
    await userEvent.click(canvas.getByRole("radio", { name: /The project's checkout/ }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title (optional)" }), "Spike")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "claude",
        checkout: "shared",
        model: "opus",
        mode: "plan",
        title: "Spike"
      },
      expect.any(Function)
    )
  }
})

export const Codex = meta.story({
  async play({ canvas, args, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Workspace")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "codex",
        checkout: "worktree",
        mode: "workspace"
      },
      expect.any(Function)
    )
  }
})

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

export const LooseningDefaultWhileAskingForModels = meta.story({
  args: {
    choices: {
      claude: {
        status: readyStatus.claude,
        defaults: { mode: "bypassPermissions", standardMode: "default" }
      },
      codex: {}
    }
  },
  async play({ canvas, args, userEvent }) {
    // Whether the default loosens permissions comes with the models: until
    // then the engineer cannot be warned, so the session cannot start.
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByText(/Waiting for Claude's modes/)).toBeInTheDocument()
    await userEvent.click(start)
    await expect(args.onCreate).not.toHaveBeenCalled()
  }
})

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
  async play({ canvas, args, userEvent }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Claude's modes and models could not be read: No answer."
    )
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
    // Not "Loading…" forever.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Unavailable")
    // Not a dead end.
    await userEvent.click(within(canvas.getByRole("alert")).getByRole("button", { name: "Retry" }))
    await expect(args.onRetry).toHaveBeenCalledWith("claude")
  }
})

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
  async play({ canvas, args, userEvent }) {
    const codex = canvas.getByRole("radio", { name: /Codex/ })
    await expect(codex).toHaveAccessibleName(/Not installed/)
    // It cannot start a session, so it cannot be chosen; the form says what to do.
    await expect(codex).toHaveAttribute("aria-disabled", "true")
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Codex is not installed. Install version 0.177.4 or later, then check again."
    )
    await userEvent.click(canvas.getByRole("button", { name: "Check again" }))
    await expect(args.onCheckAgain).toHaveBeenCalledOnce()
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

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
  },
  async play({ canvas, args, userEvent }) {
    // The form starts on the agent that can start.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await expect(args.onCreate).toHaveBeenCalledWith(
      {
        agent: "codex",
        checkout: "worktree",
        mode: "workspace"
      },
      expect.any(Function)
    )
  }
})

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
  async play({ canvas, args, userEvent }) {
    const start = canvas.getByRole("button", { name: /Start/ })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(start).toHaveAccessibleDescription(
      "Claude 2.1.1 is too old. Update it to version 2.1.326 or later, then check again."
    )
    await userEvent.click(start)
    await expect(args.onCreate).not.toHaveBeenCalled()
  }
})

export const RefusedAfterAll = meta.story({
  args: {
    // The status read says Claude is ready; the Agent Manager checks afresh.
    onCreate: fn(async () => {
      throw new AgentCliMissing({ agent: "claude", requiredVersion: "2.1.326" })
    })
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "Claude is not installed. Install version 2.1.326 or later, then check again."
    )
    // The refusal was about Claude; another choice clears it.
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.queryByRole("alert")).toBeNull()
  }
})

export const LockedWhileStarting = meta.story({
  args: { onCreate: fn(() => new Promise<never>(() => {})) },
  async play({ canvas, userEvent }) {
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
    await expect(canvas.getByRole("textbox", { name: "Title (optional)" })).toHaveAttribute(
      "readonly"
    )
  }
})

export const KeepsEachAgentsChoices = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await userEvent.click(await page.findByRole("option", { name: /^Plan/ }))
    await expect(canvas.getByRole("alert")).toHaveTextContent("Plan loosens permissions")
    await userEvent.click(canvas.getByRole("combobox", { name: "Model" }))
    await userEvent.click(await page.findByRole("option", { name: "Opus" }))
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Workspace")
    await userEvent.click(canvas.getByRole("radio", { name: /Claude/ }))
    await expect(canvas.getByRole("combobox", { name: "Model" })).toHaveTextContent("Opus")
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Plan")
  }
})

export const DefaultModelNamed = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    const model = canvas.getByRole("combobox", { name: "Model" })
    // Which model the default is, and its own description.
    await expect(model).toHaveTextContent("Default (GPT-5.5 Codex)")
    await expect(canvas.getByText("For most coding work.")).toBeInTheDocument()
    await userEvent.click(model)
    await expect(await page.findByRole("option", { name: "Default (GPT-5.5 Codex)" })).toBeVisible()
    // Offered once: as the default, not again under its own name.
    await expect(page.queryByRole("option", { name: "GPT-5.5 Codex" })).toBeNull()
    await userEvent.click(await page.findByRole("option", { name: "GPT-5.5 mini" }))
    // Not the default's description once another model is chosen.
    await expect(canvas.queryByText("For most coding work.")).toBeNull()
  }
})

export const LooseningModesMarked = meta.story({
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    // Marked in the list, before one is chosen.
    await expect(await page.findByRole("option", { name: /^Plan/ })).toHaveTextContent(
      "loosens permissions"
    )
    await expect(page.getByRole("option", { name: /^Full access/ })).toHaveTextContent(
      "loosens permissions"
    )
    await expect(page.getByRole("option", { name: /^Ask/ })).not.toHaveTextContent("loosens")
    await userEvent.keyboard("{Escape}")
  }
})

export const NotConnected = meta.story({
  args: { unavailable: "Not connected to the Agent Manager." },
  async play({ canvas }) {
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await expect(start).toHaveAccessibleDescription("Not connected to the Agent Manager.")
  }
})

export const DefaultsUnknown = meta.story({
  args: {
    choices: {
      claude: { status: readyStatus.claude, options: claudeOptions },
      codex: { status: readyStatus.codex, options: codexOptions }
    }
  },
  async play({ canvas, args, userEvent }) {
    // Never the first mode in the list: the default, once it is read.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Loading…")
    // Which the engineer has not seen, so the session cannot start yet.
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(start)
    await expect(args.onCreate).not.toHaveBeenCalled()
  }
})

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
  async play({ canvas, args, userEvent }) {
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Unavailable")
    await expect(
      canvas.getByText("Claude's mode is not known, so a session cannot be started.")
    ).toBeInTheDocument()
    await userEvent.click(canvas.getAllByRole("button", { name: "Retry" })[0]!)
    await expect(args.onRetry).toHaveBeenCalledWith("claude")
  }
})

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

export const NoSuchProject = meta.story({ args: { project: undefined } })

const claudeLoggedOut = {
  status: {
    found: true,
    path: "/usr/local/bin/claude",
    version: "2.1.330",
    requiredVersion: "2.1.326",
    loggedIn: false
  },
  options: claudeOptions,
  defaults: defaults.claude
} satisfies AgentChoices
const codexReady = { status: readyStatus.codex, options: codexOptions, defaults: defaults.codex }

/** The form, with a button that has Claude log in, as a status read on focus would show. */
function ClaudeLogsIn(props: React.ComponentProps<typeof NewSessionView>) {
  const [loggedIn, setLoggedIn] = useState(false)
  return (
    <>
      <NewSessionView
        {...props}
        choices={{
          claude: loggedIn
            ? { status: readyStatus.claude, options: claudeOptions, defaults: defaults.claude }
            : claudeLoggedOut,
          codex: codexReady
        }}
      />
      <button type="button" onClick={() => setLoggedIn(true)}>
        Claude logs in
      </button>
    </>
  )
}

export const StatusChangeKeepsTheEngineersChoice = meta.story({
  render: (args) => <ClaudeLogsIn {...args} />,
  async play({ canvas, canvasElement, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await userEvent.click(await page.findByRole("option", { name: /^Read only/ }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title (optional)" }), "Review")
    await userEvent.click(canvas.getByRole("button", { name: "Claude logs in" }))
    // The form stays as the engineer left it.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Read only")
  }
})

export const PreselectsUntilTouched = meta.story({
  render: (args) => <ClaudeLogsIn {...args} />,
  async play({ canvas, userEvent }) {
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
    // Nothing changed yet: the first ready agent is still the form's to pick.
    await userEvent.click(canvas.getByRole("button", { name: "Claude logs in" }))
    await expect(canvas.getByRole("radio", { name: /Claude/ })).toBeChecked()
  }
})

export const PrefersAKnownReadyAgent = meta.story({
  args: {
    choices: { claude: { options: claudeOptions, defaults: defaults.claude }, codex: codexReady }
  },
  async play({ canvas }) {
    // Claude's status is not known yet; Codex is known to be ready.
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toBeChecked()
  }
})

export const LooseningMarksInANarrowWindow = meta.story({
  decorators: [
    (Story) => (
      // The main area beside the sidebar in the smallest window.
      <div className="w-[460px]">
        <Story />
      </div>
    )
  ],
  async play({ canvas, canvasElement, userEvent }) {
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
})
