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
