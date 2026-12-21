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

/** Split ordinary shell lists without evaluating quotes, expansions or redirects. */
function simpleCommands(command: string) {
  const commands: Array<{ args: string[]; separator: string }> = []
  const parts =
    /[ \t\r]+|\\\n|(&&|\|\||\|&|&(?!>)|[;|\n])|((?:\d+)?(?:<<<|<<-?|<>|>>|>\||>&|<&|>|<)|&>>?)|#[^\n]*|((?:'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^\n]|[^\s'"`\\;&|<>()])+)/gy
  let args: string[] = []
  let redirectTarget = false
  let complete = true
  while (parts.lastIndex < command.length) {
    const match = parts.exec(command)
    if (match === null) {
      complete = false
      break
    }
    const [, separator, redirect, word] = match
    if (separator !== undefined) {
      if (args.length > 0) commands.push({ args, separator })
      if (redirectTarget || separator === "&") complete = false
      args = []
      redirectTarget = false
    } else if (redirect !== undefined) {
      if (redirectTarget || /<<-?$/.test(redirect)) {
        // A here-document includes literal lines after the command.
        complete = false
        break
      }
      redirectTarget = true
    } else if (word !== undefined) {
      if (!redirectTarget) {
        args.push(
          word.replace(
            /'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\([^])/g,
            (
              _,
              single: string | undefined,
              double: string | undefined,
              escaped: string | undefined
            ) => single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped ?? ""
          )
        )
      }
      redirectTarget = false
    }
  }
  if (args.length > 0) commands.push({ args, separator: "" })
  return { commands, complete: complete && !redirectTarget }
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
  if (args.some((arg) => informational.has(arg))) return false
  let index = 0
  while (assignment.test(args[index] ?? "")) index++
  if (base(args[index]) === "env") index++
  while (assignment.test(args[index] ?? "")) index++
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

function testOutcome(command: string) {
  const { commands, complete } = simpleCommands(command.trim())
  const last = commands.at(-1)
  if (last === undefined) return "none"
  if (
    complete &&
    isTest(last.args) &&
    commands.slice(0, -1).every(({ args, separator }) => args[0] === "cd" && separator === "&&") &&
    last.separator !== "|" &&
    last.separator !== "|&" &&
    last.separator !== "||" &&
    last.separator !== "&&"
  )
    return "attributed"
  return commands.some(({ args }) => isTest(args)) ? "ambiguous" : "none"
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
      let test = this.runs.get(toolCallId)
      if (
        test === undefined &&
        (name === "Bash" || name === "shell") &&
        object(rawInput) &&
        typeof rawInput.command === "string"
      ) {
        const command = name === "shell" ? shownCommand(rawInput.command) : rawInput.command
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
      if (test === undefined || !test.attributed || status === "cancelled") continue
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
