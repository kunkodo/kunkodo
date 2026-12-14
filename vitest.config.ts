import { defineConfig } from "vitest/config"

// One Vitest project per package that has tests; each package keeps its own
// `vitest.config.ts`.
export default defineConfig({
  test: {
    projects: ["packages/*/vitest.config.ts", "apps/*/vitest.config.ts"]
  }
})
