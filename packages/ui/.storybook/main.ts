import { defineMain } from "@storybook/react-vite/node"
import tailwindcss from "@tailwindcss/vite"
import { mergeConfig } from "vite"

export default defineMain({
  framework: "@storybook/react-vite",
  core: { disableTelemetry: true },
  stories: ["../src/**/*.stories.tsx"],
  addons: [
    "@storybook/addon-docs",
    "@storybook/addon-a11y",
    "@storybook/addon-themes",
    "@storybook/addon-vitest"
  ],
  viteFinal(config) {
    return mergeConfig(config, {
      oxc: { jsx: { runtime: "automatic" } },
      plugins: [tailwindcss()]
    })
  }
})
