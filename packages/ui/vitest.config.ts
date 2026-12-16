import { defineProject } from "vitest/config"

const unitTests = defineProject({
  test: {
    name: "ui",
    include: ["src/**/*.test.tsx"]
  }
})

// The Storybook test panel discovers only the standard Vitest config.
export default process.env.VITEST_STORYBOOK === "true"
  ? (await import("./vitest.storybook.config.ts")).default
  : unitTests
