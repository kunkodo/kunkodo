import { type SessionUpdateEnvelope, ToolCallId, type ToolCallUpdate } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { runsTests, TestRuns } from "./TestRuns.ts"

const call = (id: string, update: Omit<ToolCallUpdate, "toolCallId">): SessionUpdateEnvelope => ({
  cursor: 1,
  timestamp: 0,
  update: { sessionUpdate: "tool_call_update", toolCallId: ToolCallId.make(id), ...update }
})

describe("Test runs", () => {
  it.each([
    "pnpm --filter '@kunkodo/ui' test",
    "npm run test -- --watch=false",
    "yarn test",
    "bun test",
    "CI=1 pnpm exec vitest run",
    "npx --no-install jest",
    "/usr/bin/pytest -q",
    "go test ./...",
    "cargo test --workspace",
    "./node_modules/.bin/playwright test e2e",
    "python3 -m unittest",
    "uv run pytest",
    "pnpm test 2>&1",
    "pnpm test > out.log",
    "pnpm test 2>&1 | tail -20",
    "cd apps/agent-manager && pnpm test",
    "pnpm vitest run src/Foo.test.ts",
    "pnpm test:e2e",
    "pnpm run test:unit",
    "npm run --workspace package test:unit",
    "pnpm --filter @kunkodo/ui test:storybook",
    "yarn jest",
    "yarn run jest",
    "cargo test || true",
    "pnpm test | tee report",
    "pnpm test\necho done"
  ])("recognises %s", (command) => {
    expect(runsTests(command)).toBe(true)
  })

  it.each([
    "echo 'pnpm test'",
    "test -f pytest",
    "git log --grep='cargo test'",
    "npm run lint test",
    "vitest list",
    "pytest --collect-only",
    "playwright install",
    "pnpm test --help",
    "pnpm run test:unit --version",
    "yarn jest --help",
    "echo 'pytest | cargo test'",
    "echo hi # ; pnpm test"
  ])("does not recognise %s", (command) => {
    expect(runsTests(command)).toBe(false)
  })

  it("combines the command and completion without guessing a missing result", () => {
    const logs = new TestRuns()
    logs.add([
      call("a", { name: "shell", rawInput: { command: "/bin/bash -lc 'cargo test'" } }),
      call("b", { name: "Bash", rawInput: { command: "pytest" } }),
      call("c", { name: "Bash", rawInput: { command: "pnpm test" } }),
      call("d", { name: "shell", rawInput: { command: "go test ./..." } })
    ])
    logs.add([
      call("b", { status: "completed", rawOutput: "" }),
      call("a", { status: "completed", rawOutput: { exitCode: 1 } }),
      call("d", { status: "completed" }),
      call("c", { status: "failed", rawOutput: "2 tests failed" }),
      call("e", { name: "Bash", rawInput: { command: "vitest" }, status: "failed" })
    ])
    expect(logs.result).toEqual({
      cut: false,
      tests: [
        { toolCallId: "a", command: "cargo test", result: "failed" },
        { toolCallId: "b", command: "pytest", result: "passed" },
        { toolCallId: "c", command: "pnpm test", result: "failed" },
        { toolCallId: "d", command: "go test ./...", result: "unknown" },
        { toolCallId: "e", command: "vitest", result: "unknown" }
      ]
    })
  })
})

it.each([
  ["pnpm test 2>&1", "completed", "passed"],
  ["pnpm test > 'out;log'", "failed", "failed"],
  ["pnpm test &> out.log", "completed", "passed"],
  ["pnpm test 2>&1 | tail -20", "completed", "unknown"],
  ["cd apps/agent-manager && pnpm test", "failed", "failed"],
  ["echo setup && pnpm test", "failed", "unknown"],
  ["pnpm test; echo done", "completed", "unknown"],
  ["pnpm test || true", "completed", "unknown"],
  ["pnpm test\necho done", "completed", "unknown"],
  ["pnpm test", "cancelled", "unknown"]
] as const)("records %s and uses the result only when attributable", (command, status, result) => {
  const logs = new TestRuns()
  const exitCode = status === "completed" ? 0 : 1
  logs.add([
    call("claude", { name: "Bash", rawInput: { command }, status, rawOutput: "test output" }),
    call("codex", { name: "shell", rawInput: { command }, status, rawOutput: { exitCode } })
  ])
  expect(logs.result.tests).toEqual([
    { toolCallId: "claude", command, result },
    { toolCallId: "codex", command, result }
  ])
})
