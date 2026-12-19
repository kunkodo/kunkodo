import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    name: "workstream-coordinator",
    include: ["src/**/*.test.ts"],
    // The store tests build SQLite and PGlite afresh in each test
    // (`layer(…, { buildPerTest: true })`). With buildPerTest, @effect/vitest
    // applies the block's `timeout` to its hooks only, not to each test's
    // build, so PGlite's start counts against the test's own timeout: give it
    // the 30 seconds the blocks ask for. Starting PGlite takes over 5 seconds
    // when the machine is busy, as in the full `pnpm test` run.
    testTimeout: 30_000
  }
})
