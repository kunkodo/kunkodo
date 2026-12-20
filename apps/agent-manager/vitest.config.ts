import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    // Many tests use real git, SQLite and sockets, which a busy CI runner slows.
    testTimeout: 20_000,
    name: "agent-manager",
    // The eval's own unit tests; the eval itself (`evals/*.eval.ts`) is run by
    // hand with `vitest.eval.config.ts`.
    include: ["src/**/*.test.ts", "evals/**/*.test.ts"]
  }
})
