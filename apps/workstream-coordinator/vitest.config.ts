import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    name: "workstream-coordinator",
    include: ["test/**/*.test.ts"]
  }
})
