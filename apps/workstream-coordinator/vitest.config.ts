import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    name: "workstream-coordinator",
    include: ["src/**/*.test.ts"],
    // The store tests build SQLite and PGlite afresh in each test
    // (`layer(…, { buildPerTest: true })`), so PGlite's start counts against
    // each test's own timeout. A block's `timeout` cannot give it longer: with
    // buildPerTest, @effect/vitest returns before it registers the hooks that
    // use it, so it has no effect at all. Starting PGlite takes over 5 seconds
    // when the machine is busy, as in the full `pnpm test` run.
    testTimeout: 30_000
  }
})
