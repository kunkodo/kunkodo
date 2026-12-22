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
export function simpleCommands(command: string) {
  const commands: Array<{ args: string[]; separator: string; nested?: true }> = []
  const parts =
    /[ \t\r]+|\\\n|(&&|\|\||\|&|&(?!>)|\$\(|[;|\n(){}`])|((?:\d+)?(?:<<<|<<-?|<>|>>|>\||>&|<&|>|<)|&>>?)|#[^\n]*|((?:\{(?:owner|repo)\}|'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^\n]|\$(?!\()|[^\s'"`\\$;&|<>(){}])+)/gy
  let args: string[] = []
  let redirectTarget: string | undefined
  let documents: HereDocument[] = []
  let complete = true
  let depth = 0
  let backticks = false
  const add = (separator: string) => {
    if (args.length > 0)
      commands.push({ args, separator, ...(depth > 0 || backticks ? { nested: true } : {}) })
  }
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
      add(boundary)
      if (boundary === "(" || boundary === "$(") depth++
      else if (boundary === ")") depth = Math.max(0, depth - 1)
      else if (boundary === "`") backticks = !backticks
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
  add("")
  return { commands, complete: complete && redirectTarget === undefined && documents.length === 0 }
}

const assignment = /^[a-z_][a-z0-9_]*=/i
export const base = (command: string | undefined) => command?.split("/").at(-1) ?? ""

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

export function withoutPrefixes(args: ReadonlyArray<string>) {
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
