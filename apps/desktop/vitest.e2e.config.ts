import { defineConfig } from "vitest/config"

// The built app, run by Playwright's Electron support: `pnpm test:e2e`. Not
// called `vitest.config.ts`, so `pnpm test` leaves it out.
export default defineConfig({
  test: {
    // Each test starts Electron and an Agent Manager, which a busy runner slows.
    testTimeout: 120_000,
    hookTimeout: 60_000,
    name: "desktop-e2e",
    include: ["e2e/*.test.ts"],
    // One Electron at a time: each holds a window and an Agent Manager.
    fileParallelism: false
  }
})
