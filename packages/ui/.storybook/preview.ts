import addonA11y from "@storybook/addon-a11y"
import addonDocs from "@storybook/addon-docs"
import addonThemes, { withThemeByClassName } from "@storybook/addon-themes"
import addonVitest from "@storybook/addon-vitest"
import { definePreview, type ReactRenderer } from "@storybook/react-vite"
import "../src/styles.css"

const themes = { light: "", dark: "dark" }

export default definePreview({
  addons: [addonDocs(), addonA11y(), addonThemes(), addonVitest()],
  tags: ["autodocs"],
  // Every story renders in Geist, not the fallback font, before its play
  // measures anything: a web font loads only once some text asks for it, and
  // the fallbacks differ by platform (Linux's is wider than macOS's).
  loaders: [
    async () => {
      await document.fonts.load('12px "Geist Variable"')
      return {}
    },
    // The theme's class is on the root before the story first paints, as the
    // app sets it before mounting. The decorator alone sets it in an effect,
    // after that paint, so the page's transitions run from light to dark and
    // the accessibility check after `play` measures colours halfway.
    async ({ globals, parameters }) => {
      const theme: unknown = parameters.themes?.themeOverride ?? globals.theme
      document.documentElement.classList.toggle("dark", theme === "dark")
      return {}
    }
  ],
  decorators: [withThemeByClassName<ReactRenderer>({ themes, defaultTheme: "light" })],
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
