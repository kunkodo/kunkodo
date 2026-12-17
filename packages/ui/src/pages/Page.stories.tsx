import preview from "../../.storybook/preview.ts"
import { Page } from "./Page.tsx"

const meta = preview.meta({
  component: Page,
  parameters: { layout: "fullscreen" },
  args: {
    title: "Projects",
    description: "The repositories that sessions work in.",
    children: <p className="text-sm">Content</p>
  }
})

export const Default = meta.story()

export const TitleOnly = meta.story({ args: { description: undefined, children: undefined } })
