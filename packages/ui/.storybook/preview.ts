import addonA11y from "@storybook/addon-a11y"
import addonDocs from "@storybook/addon-docs"
import addonThemes, { withThemeByClassName } from "@storybook/addon-themes"
import addonVitest from "@storybook/addon-vitest"
import { definePreview, type ReactRenderer } from "@storybook/react-vite"
import "../src/styles.css"

export default definePreview({
  addons: [addonDocs(), addonA11y(), addonThemes(), addonVitest()],
  tags: ["autodocs"],
  decorators: [
    withThemeByClassName<ReactRenderer>({
      themes: { light: "", dark: "dark" },
      defaultTheme: "light"
    })
  ],
  parameters: {
    a11y: {
      test: "error",
      config: {
        rules: [
          // Base UI's focus guards are focusable on purpose, and hidden: they
          // move focus back into an open popup. Every other element is checked.
          {
            id: "aria-hidden-focus",
            selector: '[aria-hidden="true"]:not([data-base-ui-focus-guard])'
          }
        ]
      }
    },
    backgrounds: { disable: true },
    // Chromatic snapshots every story in both themes.
    chromatic: {
      modes: { light: { theme: "light" }, dark: { theme: "dark" } }
    }
  }
})
