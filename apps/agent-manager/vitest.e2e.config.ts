import { defineConfig } from "vitest/config"

// The built server with a fake agent: `pnpm test:e2e`. Not called
// `vitest.config.ts`, so `pnpm test` leaves it out.
export default defineConfig({
  test: {
    // Each test starts several processes, which a busy CI runner slows.
    testTimeout: 120_000,
    name: "agent-manager-e2e",
    include: ["e2e/*.test.ts"]
  }
})
