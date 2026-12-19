import { useState } from "react"
import { InvalidConfigOption } from "@kunkodo/protocol"
import { expect, fn, waitFor, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { claudeOptions, codexOptions, now, session } from "../../test/fixtures.ts"
import { SessionHeader } from "./SessionHeader.tsx"

const meta = preview.meta({
  component: SessionHeader,
  args: {
    session: session(1, { title: "Working session" }),
    options: claudeOptions,
    onOptions: fn(),
    onRename: fn(async () => {}),
    onConfig: fn(async () => {}),
    onClose: fn(async () => {}),
    onRemove: fn(async () => {})
  }
})

export const ReturnsFocus = meta.story({
  async play({ canvas, args, userEvent }) {
    const rename = canvas.getByRole("button", { name: "Rename" })
    await userEvent.click(rename)
    // The keyboard goes into the editor.
    const field = canvas.getByRole("textbox", { name: "Session name" })
    await expect(field).toHaveFocus()
    // Nothing to save until the name changes.
    const save = canvas.getByRole("button", { name: "Save" })
    await expect(save).toHaveAttribute("aria-disabled", "true")
    await userEvent.keyboard("{End} again")
    await userEvent.click(save)
    await expect(args.onRename).toHaveBeenCalledWith("Working session again")
    await waitFor(() => expect(rename).toHaveFocus())
    const mode = canvas.getByRole("button", { name: "Mode: Ask" })
    await userEvent.click(mode)
    await expect(canvas.getByRole("combobox", { name: "New mode" })).toHaveFocus()
    await userEvent.click(canvas.getByRole("button", { name: "Keep unchanged" }))
    await expect(mode).toHaveFocus()
  }
})

export const EscapeCloses = meta.story({
  async play({ canvas, userEvent }) {
    const close = canvas.getByRole("button", { name: "Close session" })
    await userEvent.click(close)
    // Named for what it does, and on the choice that changes nothing.
    const form = canvas.getByRole("form", { name: "Close session" })
    await expect(canvas.getByRole("button", { name: "Keep unchanged" })).toHaveFocus()
    await userEvent.keyboard("{Escape}")
    await expect(form).not.toBeInTheDocument()
    await expect(close).toHaveFocus()
  }
})

export const RenameDraftKept = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Rename" }))
    await userEvent.keyboard("{End} draft")
    // A look at the mode, and back: the name typed is still there.
    await userEvent.click(canvas.getByRole("button", { name: "Mode: Ask" }))
    await expect(canvas.getByRole("form", { name: "Change mode" })).toBeInTheDocument()
    await userEvent.click(canvas.getByRole("button", { name: "Rename" }))
    await expect(canvas.getByRole("textbox", { name: "Session name" })).toHaveValue(
      "Working session draft"
    )
  }
})

export const Closing = meta.story({
  args: {
    session: session(1, { title: "Working session", state: "running" }),
    waitingPrompts: 2,
    onClose: fn(() => new Promise<never>(() => {}))
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    // What closing drops.
    await expect(canvas.getByRole("form", { name: "Close session" })).toHaveTextContent(
      "The active turn will stop. 2 waiting prompts will be dropped."
    )
    await userEvent.click(canvas.getByRole("button", { name: "Close permanently" }))
    await expect(canvas.getByRole("button", { name: "Closing…" })).toBeInTheDocument()
  }
})

export const DefaultModel = meta.story({
  args: {
    session: session(1, { agent: "codex", config: { mode: "workspace" } }),
    options: codexOptions
  },
  async play({ canvas, args, userEvent }) {
    // Which model the default is.
    const model = canvas.getByRole("button", { name: "Model: Default (GPT-5.5 Codex)" })
    await userEvent.click(model)
    const select = canvas.getByRole("combobox", { name: "New model" })
    await expect(select).toHaveDisplayValue("Default (GPT-5.5 Codex)")
    await userEvent.selectOptions(select, "gpt-5.5-mini")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await expect(args.onConfig).toHaveBeenCalledWith("model", "gpt-5.5-mini")
  }
})

export const BackToTheDefaultModel = meta.story({
  args: {
    session: session(1, { agent: "codex", config: { mode: "workspace", model: "gpt-5.5-mini" } }),
    options: codexOptions
  },
  async play({ canvas, args, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Model: GPT-5.5 mini" }))
    // A model that was set can go back to the default.
    await userEvent.selectOptions(
      canvas.getByRole("combobox", { name: "New model" }),
      "Default (GPT-5.5 Codex)"
    )
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await expect(args.onConfig).toHaveBeenCalledWith("model", "gpt-5.5-codex")
  }
})

export const LooseningModesMarked = meta.story({
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Mode: Ask" }))
    const select = canvas.getByRole("combobox", { name: "New mode" })
    await expect(within(select).getByRole("option", { name: /^Plan/ })).toHaveTextContent(
      "Plan (loosens permissions)"
    )
    await expect(within(select).getByRole("option", { name: "Ask" })).toBeInTheDocument()
  }
})

export const RefusedByName = meta.story({
  args: {
    onConfig: fn(async (_key, value) => {
      throw new InvalidConfigOption({ configId: "mode", value })
    })
  },
  async play({ canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button", { name: "Mode: Ask" }))
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "New mode" }), "acceptEdits")
    await userEvent.click(canvas.getByRole("button", { name: "Save" }))
    await expect(
      await canvas.findByText('The agent does not accept the mode "Accept edits".')
    ).toBeInTheDocument()
    // About that value only: another clears it.
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "New mode" }), "plan")
    await expect(canvas.queryByText(/does not accept/)).toBeNull()
  }
})

/** The header before the agent's options have come, with a button that brings them. */
function SlowOptions(props: React.ComponentProps<typeof SessionHeader>) {
  const [options, setOptions] = useState<typeof codexOptions>()
  return (
    <>
      <SessionHeader {...props} options={options} />
      <button type="button" onClick={() => setOptions(codexOptions)}>
        Options arrive
      </button>
    </>
  )
}

export const OptionsStillLoading = meta.story({
  args: { session: session(1, { agent: "codex", config: { mode: "workspace" } }) },
  render: (args) => <SlowOptions {...args} />,
  async play({ canvas, userEvent }) {
    const model = canvas.getByRole("button", { name: /^Model:/ })
    await userEvent.click(model)
    // Not on the select, which waits for the options: Escape still closes.
    await expect(canvas.getByRole("button", { name: "Keep unchanged" })).toHaveFocus()
    await userEvent.keyboard("{Escape}")
    await expect(canvas.queryByRole("form", { name: "Change model" })).toBeNull()
    await expect(model).toHaveFocus()
    await userEvent.click(model)
    await userEvent.click(canvas.getByRole("button", { name: "Options arrive" }))
    const select = canvas.getByRole("combobox", { name: "New model" })
    // The model in effect, once, and nothing to save until another is chosen.
    await expect(select).toHaveDisplayValue("Default (GPT-5.5 Codex)")
    await expect(
      within(select).getAllByRole("option", { name: "Default (GPT-5.5 Codex)" })
    ).toHaveLength(1)
    await expect(canvas.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true"
    )
  }
})

function ClosingHeader({ args }: { readonly args: React.ComponentProps<typeof SessionHeader> }) {
  const [closed, setClosed] = useState(false)
  const [removed, setRemoved] = useState(false)
  const checkout = args.session.checkout
  return (
    <SessionHeader
      {...args}
      session={{
        ...args.session,
        ...(closed ? { closedAt: now } : {}),
        checkout: checkout.type === "worktree" ? { ...checkout, removed } : checkout
      }}
      onClose={async () => {
        setClosed(true)
      }}
      onRemove={async () => {
        setRemoved(true)
      }}
    />
  )
}

export const RemovedControl = meta.story({
  render: (args) => <ClosingHeader args={args} />,
  async play({ canvas, userEvent }) {
    const heading = canvas.getByRole("heading", { name: "Working session" })
    await userEvent.click(canvas.getByRole("button", { name: "Close session" }))
    await userEvent.click(canvas.getByRole("button", { name: "Close permanently" }))
    await waitFor(() => expect(heading).toHaveFocus())
    await userEvent.click(canvas.getByRole("button", { name: "Remove worktree" }))
    await userEvent.click(canvas.getByRole("button", { name: "Remove checkout" }))
    await waitFor(() => expect(heading).toHaveFocus())
  }
})
