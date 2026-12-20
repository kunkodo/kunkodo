import { defineConfig } from "vitest/config"

if (process.env.CI) throw new Error("The Agent Manager eval must be run by hand")

export default defineConfig({
  test: {
    name: "agent-manager-mcp-eval",
    include: ["evals/*.eval.ts"],
    testTimeout: 300_000,
    fileParallelism: false
  }
})
