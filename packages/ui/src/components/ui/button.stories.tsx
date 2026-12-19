import { Plus } from "lucide-react"
import type { ComponentProps } from "react"
import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { Button } from "./button.tsx"

// react-docgen can't infer the unions from class-variance-authority.
type ButtonProps = ComponentProps<typeof Button>
const variants = [
  "default",
  "outline",
  "secondary",
  "ghost",
  "destructive",
  "link"
] satisfies ButtonProps["variant"][]
const sizes = [
  "default",
  "xs",
  "sm",
  "lg",
  "icon",
  "icon-xs",
  "icon-sm",
  "icon-lg"
] satisfies ButtonProps["size"][]

const meta = preview.meta({
  component: Button,
  args: {
    children: "New session",
    onClick: fn(),
    variant: "default",
    size: "default",
    disabled: false
  },
  argTypes: {
    variant: {
      options: variants,
      table: { type: { summary: variants.join(" | ") } },
      control: "select"
    },
    size: {
      options: sizes,
      table: { type: { summary: sizes.join(" | ") } },
      control: "select"
    }
  }
})

export const Default = meta.story({
  async play({ args, canvas, userEvent }) {
    await userEvent.click(canvas.getByRole("button"))
    await expect(args.onClick).toHaveBeenCalledOnce()
  }
})

export const Compact = meta.story({ args: { variant: "outline", size: "sm" } })

export const Icon = meta.story({
  args: { "aria-label": "New session", size: "icon", children: <Plus /> }
})

export const Disabled = meta.story({
  args: { disabled: true },
  async play({ canvas }) {
    await expect(canvas.getByRole("button")).toBeDisabled()
  }
})

export const FocusableWhenDisabled = meta.story({
  args: { disabled: true, focusableWhenDisabled: true },
  async play({ args, canvas, userEvent }) {
    const button = canvas.getByRole("button")
    // Still in the tab order, so a screen reader finds it and why it waits…
    await userEvent.tab()
    await expect(button).toHaveFocus()
    await expect(button).toHaveAttribute("aria-disabled", "true")
    // …and it looks as disabled as a `disabled` one: a click does nothing.
    await expect(getComputedStyle(button).opacity).toBe("0.5")
    await userEvent.click(button)
    await expect(args.onClick).not.toHaveBeenCalled()
  }
})

// Spike: does Chromatic snapshot `.test` entries?
Compact.test("(a) plain test clicks once", async ({ args, canvas, userEvent }) => {
  await userEvent.click(canvas.getByRole("button"))
  await expect(args.onClick).toHaveBeenCalledOnce()
})

Compact.test(
  "(b) snapshot disabled",
  { parameters: { chromatic: { disableSnapshot: true } } },
  async ({ canvas }) => {
    await expect(canvas.getByRole("button")).toHaveTextContent("New session")
  }
)

Compact.test(
  "(c) render replaced",
  {
    render: () => <Button variant="destructive">Replaced</Button>
  },
  async ({ canvas }) => {
    const button = canvas.getByRole("button")
    await expect(button).toHaveTextContent("Replaced")
    await expect(button).not.toHaveTextContent("New session")
  }
)
