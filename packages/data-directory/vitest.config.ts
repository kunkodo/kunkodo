import { defineProject } from "vitest/config"

export default defineProject({
  test: {
    name: "data-directory",
    include: ["src/**/*.test.ts"]
  }
})
