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

interface HereDocument {
  readonly marker: string
  readonly stripTabs: boolean
}

function skipHereDocuments(command: string, start: number, documents: ReadonlyArray<HereDocument>) {
  let offset = start
  for (const { marker, stripTabs } of documents) {
    let matched = false
    while (offset < command.length) {
      const nextLine = command.indexOf("\n", offset)
      const end = nextLine === -1 ? command.length : nextLine
      const line = command.slice(offset, end)
      offset = nextLine === -1 ? end : end + 1
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === marker) {
        matched = true
        break
      }
    }
    if (!matched) return undefined
  }
  return offset
}

const controlWords = new Set(["do", "done", "if", "then", "elif", "else", "fi", "while", "until"])
const listSeparators = new Set(["&&", "||", "|", "|&", ";", "\n"])

/** Find simple commands without evaluating quotes, expansions or redirects. */
function simpleCommands(command: string) {
  const commands: Array<{ args: string[]; separator: string }> = []
  const parts =
    /[ \t\r]+|\\\n|(&&|\|\||\|&|&(?!>)|\$\(|[;|\n(){}`])|((?:\d+)?(?:<<<|<<-?|<>|>>|>\||>&|<&|>|<)|&>>?)|#[^\n]*|((?:'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^\n]|\$(?!\()|[^\s'"`\\$;&|<>(){}])+)/gy
  let args: string[] = []
  let redirectTarget: string | undefined
  let documents: HereDocument[] = []
  let complete = true
  while (parts.lastIndex < command.length) {
    const match = parts.exec(command)
    if (match === null) {
      complete = false
      break
    }
    const [, separator, redirect, word] = match
    const boundary =
      separator ??
      (args.length === 0 &&
      redirectTarget === undefined &&
      word !== undefined &&
      controlWords.has(word)
        ? word
        : undefined)
    if (boundary !== undefined) {
      if (args.length > 0) commands.push({ args, separator: boundary })
      if (redirectTarget !== undefined || !listSeparators.has(boundary)) complete = false
      args = []
      redirectTarget = undefined
      if (boundary === "\n" && documents.length > 0) {
        const next = skipHereDocuments(command, parts.lastIndex, documents)
        if (next === undefined) {
          complete = false
          break
        }
        parts.lastIndex = next
        documents = []
      }
    } else if (redirect !== undefined) {
      if (redirectTarget !== undefined) complete = false
      redirectTarget = redirect
    } else if (word !== undefined) {
      const value = word.replace(
        /'([^']*)'|"((?:[^"\\]|\\[^])*)"|\\([^])/g,
        (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
          single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped ?? ""
      )
      if (redirectTarget === undefined) args.push(value)
      else if (/^(?:\d+)?<<-?$/.test(redirectTarget))
        documents.push({ marker: value, stripTabs: redirectTarget.endsWith("-") })
      redirectTarget = undefined
    }
  }
  if (args.length > 0) commands.push({ args, separator: "" })
  return { commands, complete: complete && redirectTarget === undefined && documents.length === 0 }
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

/** Utility prefixes can run a test even when their own result is ambiguous. */
const prefixes = new Map<string, ReadonlyArray<string>>([
  ["env", ["-u", "--unset", "-C", "--chdir"]],
  ["timeout", ["-s", "--signal", "-k", "--kill-after"]],
  ["time", ["-f", "--format", "-o", "--output"]],
  [
    "xvfb-run",
    [
      "-e",
      "--error-file",
      "-f",
      "--auth-file",
      "-n",
      "--server-num",
      "-p",
      "--xauth-protocol",
      "-s",
      "--server-args",
      "-w",
      "--wait"
    ]
  ],
  ["nice", ["-n", "--adjustment"]],
  ["nohup", []],
  ["exec", ["-a"]],
  ["command", []],
  ["!", []]
])

function withoutPrefixes(args: ReadonlyArray<string>) {
  let index = 0
  let wrappers = 0
  let attributable = true
  while (index < args.length) {
    if (assignment.test(args[index] ?? "")) {
      index++
      continue
    }

    const prefix = base(args[index])
    // `mise exec` (or `mise x`) takes its own arguments up to `--`.
    if (prefix === "mise" && (args[index + 1] === "exec" || args[index + 1] === "x")) {
      const end = args.indexOf("--", index + 2)
      if (end === -1) break
      index = end + 1
      wrappers++
      attributable = false
      continue
    }
    const options = prefixes.get(prefix)
    if (options === undefined) break
    index++
    wrappers++
    const firstOption = index
    while (args[index]?.startsWith("-")) {
      const flag = args[index++]
      if (flag === "--") break
      if (prefix === "command" && (flag === "-v" || flag === "-V"))
        return { args: [], attributable: false }
      if (flag !== undefined && options.includes(flag)) index++
    }
    attributable &&=
      (prefix === "time" || prefix === "timeout") && wrappers === 1 && index === firstOption
    if (prefix === "timeout" && !/^\d+(?:\.\d+)?[smhd]?$/.test(args[index++] ?? ""))
      return { args: [], attributable: false }
  }
  return { args: args.slice(index), attributable }
}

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
