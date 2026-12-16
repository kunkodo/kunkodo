import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    // Many tests use real git, SQLite and sockets, which a busy CI runner slows.
    testTimeout: 20_000,
    name: "agent-manager",
    include: ["src/**/*.test.ts"]
  }
})
