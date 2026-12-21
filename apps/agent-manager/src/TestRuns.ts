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
import { base, simpleCommands, withoutPrefixes } from "./ShellCommand.ts"
import { shownCommand } from "./drivers/CodexMessages.ts"

type TestRun = EvidenceEntryInput["tests"][number]
const object = Schema.is(Schema.JsonObject)

export const shellExitCode = (output: ToolCallUpdate["rawOutput"]) =>
  object(output) && typeof output.exitCode === "number" ? output.exitCode : undefined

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

const informational = new Set([
  "--help",
  "-h",
  "--version",
  "-V",
  "--listTests",
  "--collect-only",
  "--list"
])

function isTest(args: ReadonlyArray<string>): boolean {
  let index = 0
  let runner = base(args[index++])
  index = afterOptions(args, index)
  if (managers.has(runner)) {
    if (args[index] === "run") index = afterOptions(args, index + 1)
    if (/^test(?::.+)?$/.test(args[index] ?? "")) return true
    if (["exec", "dlx", "x"].includes(args[index] ?? "")) index++
    index = afterOptions(args, index)
    if (args[index] === "--") index++
    runner = base(args[index++])
  } else if (runner === "npx" || runner === "bunx" || (runner === "uv" && args[index] === "run")) {
    if (runner === "uv") index++
    index = afterOptions(args, index)
    if (args[index] === "--") index++
    runner = base(args[index++])
  }
  if (runner === "vitest" && ["list", "init", "bench"].includes(args[index] ?? "")) return false
  if (runner === "playwright") return args[index] === "test"
  if (direct.has(runner)) return true
  if (["go", "cargo", "dotnet", "deno", "gradle", "gradlew"].includes(runner))
    return args[index] === "test"
  if (/^python(?:3(?:\.\d+)?)?$/.test(runner))
    return args[index] === "-m" && ["pytest", "unittest"].includes(args[index + 1] ?? "")
  return runner === "node" && args[index] === "--test"
}

function testInvocation(args: ReadonlyArray<string>) {
  if (args.some((arg) => informational.has(arg))) return "none"
  const invocation = withoutPrefixes(args)
  if (!isTest(invocation.args)) return "none"
  return invocation.attributable ? "attributed" : "ambiguous"
}

function testOutcome(command: string) {
  const { commands, complete } = simpleCommands(command.trim())
  const last = commands.at(-1)
  if (last === undefined) return "none"
  const outcome = testInvocation(last.args)
  if (
    outcome === "attributed" &&
    complete &&
    (last.separator === "" || last.separator === "\n") &&
    commands
      .slice(0, -1)
      .every(({ args, separator }) => args[0] === "cd" && args.length === 2 && separator === "&&")
  )
    return "attributed"
  return outcome !== "none" ||
    commands.slice(0, -1).some(({ args }) => testInvocation(args) !== "none")
    ? "ambiguous"
    : "none"
}

export const runsTests = (command: string) => testOutcome(command) !== "none"

/** Keeps only recognised test commands and merges their later tool updates by id. */
export class TestRuns {
  private readonly runs = new Map<
    ToolCallId,
    { run: TestRun; codex: boolean; attributed: boolean }
  >()
  private truncated = false

  add(updates: ReadonlyArray<SessionUpdateEnvelope>) {
    for (const { update } of updates) {
      if (update.sessionUpdate !== "tool_call_update") continue
      const { toolCallId, name, rawInput, rawOutput, status } = update
      const input = object(rawInput) ? rawInput : undefined
      let test = this.runs.get(toolCallId)
      if (
        test === undefined &&
        (name === "Bash" || name === "shell") &&
        typeof input?.command === "string"
      ) {
        const command = name === "shell" ? shownCommand(input.command) : input.command
        const outcome = testOutcome(command)
        if (outcome === "none") continue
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
          attributed: outcome === "attributed",
          run: {
            toolCallId,
            command: bounded,
            result: "unknown"
          }
        }
        this.runs.set(toolCallId, test)
      }
      if (test === undefined) continue
      if (status === "cancelled" || input?.run_in_background === true) {
        test.attributed = false
        test.run = { ...test.run, result: "unknown" }
      }
      if (!test.attributed) continue
      const code = shellExitCode(rawOutput)
      if (test.codex && code !== undefined)
        test.run = { ...test.run, result: code === 0 ? "passed" : "failed" }
      // Claude's result update has a string, including for a silent command.
      // A synthetic failure at turn end has no result and no known outcome,
      // and a call moved to the background names its task instead.
      if (
        !test.codex &&
        typeof rawOutput === "string" &&
        (status === "completed" || status === "failed")
      )
        test.run = { ...test.run, result: status === "completed" ? "passed" : "failed" }
    }
  }

  get result() {
    return { tests: [...this.runs.values()].map(({ run }) => run), cut: this.truncated }
  }
}
