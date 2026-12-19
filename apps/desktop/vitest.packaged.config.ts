import { defineConfig } from "vitest/config"

// The packaged app, from its own executable: `pnpm test:e2e:packaged`, after
// `pnpm package`. Not called `vitest.config.ts`, so `pnpm test` leaves it out,
// and `test:e2e` runs `e2e/*.test.ts` only.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 60_000,
    name: "desktop-packaged",
    include: ["e2e/packaged/*.test.ts"],
    fileParallelism: false
  }
})
