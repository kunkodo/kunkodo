import { defineMain } from "@storybook/react-vite/node"
import tailwindcss from "@tailwindcss/vite"
import { mergeConfig } from "vite"

export default defineMain({
  framework: "@storybook/react-vite",
  core: { disableTelemetry: true },
  // `Story.test` (decision 0020 in docs/workstreams/client).
  features: { experimentalTestSyntax: true },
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
      // Start browser tests with the lazy chat imports already optimized.
      optimizeDeps: {
        include: [
          "@pierre/diffs",
          "@shikijs/engine-javascript",
          "@shikijs/themes/github-dark-high-contrast",
          "@shikijs/themes/github-light-high-contrast",
          "shiki/core",
          "shiki/langs",
          "streamdown/core"
        ]
      },
      plugins: [tailwindcss()]
    })
  }
})
