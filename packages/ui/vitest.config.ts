import { storybookTest } from "@storybook/addon-vitest/vitest-plugin"
import { playwright } from "@vitest/browser-playwright"
import { join } from "node:path"
import { defineConfig } from "vitest/config"

// Two projects: the unit tests, and the stories run as tests in Chromium. The
// root `pnpm test` leaves the stories out, so that it needs no browser: there
// the project is named `@kunkodo/ui (storybook)`, after the package. `pnpm
// test:storybook` runs them.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "ui",
          include: ["src/**/*.test.ts", "src/**/*.test.tsx"]
        }
      },
      {
        // From the root config too, so the folder is not taken from the cwd.
        plugins: [storybookTest({ configDir: join(import.meta.dirname, ".storybook") })],
        test: {
          name: "storybook",
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }]
          }
        }
      }
    ]
  }
})
