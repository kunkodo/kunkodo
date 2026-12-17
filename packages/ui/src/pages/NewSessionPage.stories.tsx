import { AgentCliMissing } from "@kunkodo/protocol"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../.storybook/preview.ts"
import { claudeOptions, codexOptions, defaults, project, readyStatus } from "../test/fixtures.ts"
import { NewSessionView } from "./NewSessionPage.tsx"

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
    await expect(canvas.getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "Agent's default"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith({
      agent: "claude",
      checkout: "worktree",
      mode: "default"
    })
    // Kept while the session starts.
    await expect(canvas.getByRole("button", { name: /Start/ })).toHaveFocus()
  }
})

export const ChoosingALooseningMode = meta.story({
  async play({ canvas, canvasElement, args, userEvent }) {
    const page = within(canvasElement.ownerDocument.body)
    await userEvent.click(canvas.getByRole("combobox", { name: "Mode" }))
    await userEvent.click(await page.findByRole("option", { name: "Plan" }))
    await expect(canvas.getByRole("alert")).toHaveTextContent("Plan loosens permissions")
    await userEvent.click(canvas.getByRole("combobox", { name: "Model" }))
    await userEvent.click(await page.findByRole("option", { name: "Opus" }))
    await userEvent.click(canvas.getByRole("radio", { name: /The project's checkout/ }))
    await userEvent.type(canvas.getByRole("textbox", { name: "Title (optional)" }), "Spike")
    await userEvent.click(canvas.getByRole("button", { name: "Start Claude session" }))
    await expect(args.onCreate).toHaveBeenCalledWith({
      agent: "claude",
      checkout: "shared",
      model: "opus",
      mode: "plan",
      title: "Spike"
    })
  }
})

export const Codex = meta.story({
  async play({ canvas, args, userEvent }) {
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent("Workspace")
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    await expect(args.onCreate).toHaveBeenCalledWith({
      agent: "codex",
      checkout: "worktree",
      mode: "workspace"
    })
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
    }
  },
  async play({ canvas }) {
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Claude's modes and models could not be read: No answer."
    )
    await expect(canvas.getByRole("button", { name: "Start Claude session" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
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
    onCreate: fn(async () => {
      throw new AgentCliMissing({ agent: "codex", requiredVersion: "0.177.4" })
    })
  },
  async play({ canvas, userEvent }) {
    await expect(canvas.getByRole("radio", { name: /Codex/ })).toHaveAccessibleName(/Not installed/)
    await userEvent.click(canvas.getByRole("radio", { name: /Codex/ }))
    await expect(canvas.getAllByRole("alert")[0]).toHaveTextContent(
      "Codex is not installed. Version 0.177.4 or later is needed."
    )
    await userEvent.click(canvas.getByRole("button", { name: "Start Codex session" }))
    // The refusal, below the warning.
    await waitFor(() => expect(canvas.getAllByRole("alert")).toHaveLength(2))
    await expect(canvas.getAllByRole("alert")[1]).toHaveTextContent(
      "Codex is not installed. Version 0.177.4 or later is needed."
    )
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
    // Never the first mode in the list: the Agent Manager's default.
    await expect(canvas.getByRole("combobox", { name: "Mode" })).toHaveTextContent(
      "The agent's default"
    )
    // Which the engineer has not seen, so the session cannot start yet.
    const start = canvas.getByRole("button", { name: "Start Claude session" })
    await expect(start).toHaveAttribute("aria-disabled", "true")
    await userEvent.click(start)
    await expect(args.onCreate).not.toHaveBeenCalled()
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
  async play({ canvas }) {
    await expect(canvas.getByRole("radio", { name: /Claude/ })).toHaveAccessibleName(
      /Could not be checked/
    )
    await expect(canvas.getByRole("alert")).toHaveTextContent(
      "Claude could not be checked: Could not check Claude Code."
    )
  }
})

export const NoSuchProject = meta.story({ args: { project: undefined } })
