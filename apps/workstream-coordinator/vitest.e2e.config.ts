import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    name: "workstream-coordinator-e2e",
    include: ["e2e/*.test.ts"],
    testTimeout: 40_000
  }
})
