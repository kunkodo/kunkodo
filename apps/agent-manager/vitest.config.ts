import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    name: "agent-manager",
    include: ["test/**/*.test.ts"]
  }
})
