import { defineConfig } from "vitest/config"

// The installed CLIs, with the engineer's login: `test:live`, by hand. See
// "Live tests" in `AGENTS.md`.
export default defineConfig({
  test: {
    // A model answers in its own time.
    testTimeout: 600_000,
    name: "agent-manager-live",
    include: ["e2e/live/*.test.ts"],
    setupFiles: ["e2e/support/LiveSetup.ts"],
    // A few agents at a time, so one file after the other.
    fileParallelism: false,
    maxConcurrency: 4
  }
})
