import {
  type EvidenceEntryInput,
  maxEvidenceTests,
  maxTestCommandLength,
  maxToolCallIdLength,
  type SessionUpdateEnvelope,
  type ToolCallId,
  type ToolCallUpdate
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { shownCommand } from "./drivers/CodexMessages.ts"

type TestRun = EvidenceEntryInput["tests"][number]
const object = Schema.is(Schema.JsonObject)

export const shellExitCode = (output: ToolCallUpdate["rawOutput"]) =>
  object(output) && typeof output.exitCode === "number" ? output.exitCode : undefined

/** A single shell command, with simple quoting and backslash escapes. */
function words(command: string) {
  const tokens: string[] = []
  const parts = /[ \t]+|(?:'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^\n]|[^\s'"`\\;&|<>()#])+/gy
  while (parts.lastIndex < command.length) {
    const match = parts.exec(command)
    if (match === null) return []
    const token = match[0]
    if (token.trim() === "") continue
    tokens.push(
      token.replace(
        /'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\([^])/g,
        (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
          single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped ?? ""
      )
    )
  }
  return tokens
}

const direct = new Set(["vitest", "jest", "pytest", "mocha", "ava", "playwright", "phpunit"])
const managers = new Set(["pnpm", "npm", "yarn", "bun"])
const withValue = new Set([
  "--filter",
  "-F",
  "--dir",
  "-C",
  "--prefix",
  "--workspace",
  "-w",
  "--cwd"
])
const flags = new Set([
  "--recursive",
  "-r",
  "--workspaces",
  "--silent",
  "-s",
  "--no-install",
  "--yes",
  "-y"
])
const assignment = /^[a-z_][a-z0-9_]*=/i
const base = (command: string | undefined) => command?.split("/").at(-1) ?? ""

function afterOptions(args: ReadonlyArray<string>, index: number) {
  while (args[index] !== undefined) {
    const arg = args[index] ?? ""
    if (withValue.has(arg)) index += 2
    else if (flags.has(arg) || (arg.includes("=") && withValue.has(arg.split("=")[0] ?? "")))
      index++
    else break
  }
  return index
}

/** Recognises commands whose shell result can be attributed to one test invocation. */
export function runsTests(command: string): boolean {
  const args = words(command.trim())
  let index = 0
  while (assignment.test(args[index] ?? "")) index++
  if (base(args[index]) === "env") index++
  while (assignment.test(args[index] ?? "")) index++
  let runner = base(args[index++])
  index = afterOptions(args, index)
  if (managers.has(runner) && args[index] === "test") return true
  if (managers.has(runner) && args[index] === "run" && args[index + 1] === "test") return true

  if (
    runner === "npx" ||
    runner === "bunx" ||
    (managers.has(runner) && ["exec", "dlx", "x"].includes(args[index] ?? "")) ||
    (runner === "uv" && args[index] === "run")
  ) {
    if (runner !== "npx" && runner !== "bunx") index++
    index = afterOptions(args, index)
    runner = base(args[index++])
  }
  if (
    args
      .slice(index)
      .some((arg) =>
        ["--help", "-h", "--version", "--listTests", "--collect-only", "--list"].includes(arg)
      )
  )
    return false
  if (runner === "vitest" && ["list", "init", "bench"].includes(args[index] ?? "")) return false
  if (runner === "playwright") return args[index] === "test"
  if (direct.has(runner)) return true
  if (["go", "cargo", "dotnet", "deno", "gradle", "gradlew"].includes(runner))
    return args[index] === "test"
  if (/^python(?:3(?:\.\d+)?)?$/.test(runner))
    return args[index] === "-m" && ["pytest", "unittest"].includes(args[index + 1] ?? "")
  return runner === "node" && args[index] === "--test"
}

/** Keeps only recognised test commands and merges their later tool updates by id. */
export class TestRuns {
  private readonly runs = new Map<ToolCallId, { run: TestRun; codex: boolean }>()
  private truncated = false

  add(updates: ReadonlyArray<SessionUpdateEnvelope>) {
    for (const { update } of updates) {
      if (update.sessionUpdate !== "tool_call_update") continue
      const { toolCallId, name, rawInput, rawOutput, status } = update
      let test = this.runs.get(toolCallId)
      if (
        test === undefined &&
        (name === "Bash" || name === "shell") &&
        object(rawInput) &&
        typeof rawInput.command === "string"
      ) {
        const command = name === "shell" ? shownCommand(rawInput.command) : rawInput.command
        if (!runsTests(command)) continue
        if (
          this.runs.size >= maxEvidenceTests ||
          toolCallId.length > maxToolCallIdLength ||
          toolCallId.includes("\0") ||
          !toolCallId.isWellFormed()
        ) {
          this.truncated = true
          continue
        }
        const bounded = command
          .slice(0, maxTestCommandLength)
          .replaceAll("\0", "\uFFFD")
          .toWellFormed()
        this.truncated ||= bounded !== command
        test = {
          codex: name === "shell",
          run: {
            toolCallId,
            command: bounded,
            result: "unknown"
          }
        }
        this.runs.set(toolCallId, test)
      }
      if (test === undefined) continue
      const code = shellExitCode(rawOutput)
      if (test.codex && code !== undefined)
        test.run = { ...test.run, result: code === 0 ? "passed" : "failed" }
      // Claude's result update has a string, including for a silent command.
      // A synthetic failure at turn end has no result and no known outcome.
      if (
        !test.codex &&
        typeof rawOutput === "string" &&
        !rawOutput.startsWith("Claude's automatic check refused this call.") &&
        (status === "completed" || status === "failed")
      )
        test.run = { ...test.run, result: status === "completed" ? "passed" : "failed" }
    }
  }

  get result() {
    return { tests: [...this.runs.values()].map(({ run }) => run), cut: this.truncated }
  }
}
