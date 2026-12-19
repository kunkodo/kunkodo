import { Plus } from "lucide-react"
import type { ComponentProps } from "react"
import { expect, fn } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { noSnapshot } from "../../test/storyTest.ts"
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

export const Default = meta.story()

Default.test("a click calls onClick", noSnapshot, async ({ args, canvas, userEvent }) => {
  await userEvent.click(canvas.getByRole("button"))
  await expect(args.onClick).toHaveBeenCalledOnce()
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
  async play({ canvas, userEvent }) {
    const button = canvas.getByRole("button")
    // Still in the tab order, so a screen reader finds it and why it waits…
    await userEvent.tab()
    await expect(button).toHaveFocus()
    await expect(button).toHaveAttribute("aria-disabled", "true")
    // …and it looks as disabled as a `disabled` one.
    await expect(getComputedStyle(button).opacity).toBe("0.5")
  }
})

FocusableWhenDisabled.test(
  "a click does nothing",
  noSnapshot,
  async ({ args, canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole("button"))
    await expect(args.onClick).not.toHaveBeenCalled()
  }
)
