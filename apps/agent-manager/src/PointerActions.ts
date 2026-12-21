import {
  type ForgeItemRef,
  forgeItemRefOf,
  githubHost,
  integrationKeyOfHost,
  maxToolCallIdLength,
  PointerEntryInput,
  type ToolCallContent,
  type ToolCallId,
  type ToolCallUpdate
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { shownCommand } from "./drivers/CodexMessages.ts"
import { base, simpleCommands, withoutPrefixes } from "./ShellCommand.ts"
import { shellExitCode } from "./TestRuns.ts"

const pointerFields = PointerEntryInput.fields
export const PointerAction = Schema.Struct({
  action: pointerFields.action,
  link: pointerFields.link,
  toolCallId: pointerFields.toolCallId
})
export type PointerAction = typeof PointerAction.Type
type Action = PointerAction["action"]
type Kind = "issue" | "pull-request"
type Item = ForgeItemRef

const object = Schema.is(Schema.JsonObject)
const jsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const itemKinds: Record<Action, readonly string[]> = {
  pull_request_opened: ["pull-request"],
  issue_opened: ["issue"],
  pushed: ["commit"],
  commented: ["issue", "pull-request", "commit"],
  merged: ["pull-request"]
}

const tools = new Map<string, Action>([
  ["create_pull_request", "pull_request_opened"],
  ["create_issue", "issue_opened"],
  ["add_issue_comment", "commented"],
  ["pull_request_review_write", "commented"],
  ["merge_pull_request", "merged"]
])

const isMcp = (name: string) => /^mcp__(?:github|github-mcp-server)__(\w+)$/.exec(name)?.[1]

const valueOptions = new Set([
  "--repo",
  "-R",
  "--hostname",
  "--login",
  "-l",
  "--method",
  "-X",
  "--field",
  "-F",
  "--raw-field",
  "-f",
  "--input",
  "--jq",
  "-q",
  "--template",
  "-t",
  "--header",
  "-H",
  "--body",
  "-b",
  "--body-file",
  "--title",
  "--head",
  "--base",
  "-B",
  "--label",
  "--assignee",
  "-a",
  "--milestone",
  "-m",
  "--project",
  "-p",
  "--reviewer",
  "-r",
  "--recover",
  "--commit-subject",
  "--commit-body",
  "--match-head-commit",
  "--author-email",
  "--output",
  "-o",
  "--description",
  "-d",
  "--remote"
])

function options(args: readonly string[]) {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  const positionals: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ""
    if (arg === "--") {
      positionals.push(...args.slice(index + 1))
      break
    }
    if (!arg.startsWith("-")) {
      positionals.push(arg)
      continue
    }
    const equal = arg.indexOf("=")
    const key = equal === -1 ? arg : arg.slice(0, equal)
    flags.add(key)
    if (equal !== -1) values.set(key, arg.slice(equal + 1))
    else if (valueOptions.has(key)) values.set(key, args[++index] ?? "")
  }
  return { values, flags, positionals }
}

const repoPattern = /^[\w.-]+\/[\w.-]+$/
const numberPattern = /^[1-9]\d*$/

function itemAt(host: string, repo: string, kind: Kind, number: unknown) {
  const integration = integrationKeyOfHost(host)
  const id = typeof number === "number" ? String(number) : number
  if (
    integration === undefined ||
    !repoPattern.test(repo) ||
    typeof id !== "string" ||
    !numberPattern.test(id)
  )
    return undefined
  const path = kind === "issue" ? "issues" : integration.provider === "github" ? "pull" : "pulls"
  return forgeItemRefOf(`https://${integration.host}/${repo}/${path}/${id}`)
}

function singleItem(items: readonly Item[]) {
  const unique = new Map(items.map((item) => [item.url, item]))
  return unique.size === 1 ? unique.values().next().value : undefined
}

function resultItems(output: string) {
  // A structured response's body/title can contain links to unrelated items.
  const json = jsonObject(output.trim())
  if (json._tag === "Some") {
    const result = json.value
    const records = [result, result.pullRequest, result.pull_request, result.issue, result.comment]
    return records.filter(object).flatMap((record) =>
      ["html_url", "htmlUrl", "url", "pull_request_url", "issue_url"].flatMap((field) => {
        const target = record[field]
        if (typeof target !== "string") return []
        const item = forgeItemRefOf(target)
        return item === undefined ? [] : [item]
      })
    )
  }
  // The CLI prints its result as an address, possibly inside an OSC link or
  // with surrounding text. Ignore terminal control sequences first.
  // oxlint-disable-next-line no-control-regex -- These are terminal escape sequences.
  const plain = output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  return [...plain.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)].flatMap(([url]) => {
    const item = forgeItemRefOf(url.replace(/[.,;]+$/, ""))
    return item === undefined ? [] : [item]
  })
}

function apiAction(args: readonly string[], output: string) {
  const { values, flags, positionals } = options(args)
  const method = (
    values.get("--method") ??
    values.get("-X") ??
    (["-f", "-F", "--field", "--raw-field"].some((flag) => flags.has(flag)) ? "POST" : "GET")
  ).toUpperCase()
  const [endpoint] = positionals
  const match =
    /^\/?repos\/([\w.-]+\/[\w.-]+)\/(pulls|issues)(?:\/([1-9]\d*)\/(comments|reviews|merge))?$/.exec(
      endpoint ?? ""
    )
  if (match === null) return
  const [, repo = "", collection, number, operation] = match
  const kind = collection === "pulls" ? "pull-request" : "issue"
  const host = values.get("--hostname") ?? githubHost
  const json = jsonObject(output.trim())
  const result = json._tag === "Some" ? json.value : undefined
  if (
    method === "PUT" &&
    kind === "pull-request" &&
    operation === "merge" &&
    result?.merged === true
  )
    return { action: "merged" as const, item: itemAt(host, repo, kind, number) }
  if (method !== "POST") return
  if (operation === undefined) {
    const printed = singleItem(
      resultItems(output).filter(
        (item) => item.kind === kind && item.forge.repo.toLowerCase() === repo.toLowerCase()
      )
    )
    return {
      action: kind === "issue" ? ("issue_opened" as const) : ("pull_request_opened" as const),
      item: printed ?? itemAt(host, repo, kind, result?.number)
    }
  }
  if (
    operation === "comments" ||
    (kind === "pull-request" &&
      operation === "reviews" &&
      ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].some((state) => result?.state === state))
  )
    return {
      action: "commented" as const,
      // GitHub posts conversation comments on PRs through the issues API.
      // Only the result tells which kind of item received an issue comment.
      item:
        singleItem(
          resultItems(output).filter(
            (item) =>
              (kind === "issue"
                ? item.kind === "issue" || item.kind === "pull-request"
                : item.kind === kind) &&
              item.forge.repo.toLowerCase() === repo.toLowerCase() &&
              item.forge.number === Number(number)
          )
        ) ?? (kind === "pull-request" ? itemAt(host, repo, kind, number) : undefined)
    }
}

function pushItems(output: string) {
  const items = new Map<string, Item>()
  let remote: URL | undefined
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("To ")) {
      const address = line.slice(3).trim()
      const scp = address.includes("://")
        ? null
        : /^(?:[^@/:]+@)?([\w.-]+):([\w./-]+)$/.exec(address)
      const url = scp === null ? address : `ssh://${scp[1]}/${scp[2]}`
      remote = URL.canParse(url) ? new URL(url) : undefined
      continue
    }
    const sha = /^\s*(?:\+\s+)?[\da-f]{7,64}\.{2,3}([\da-f]{7,64})\s+\S+\s+->\s+\S/i.exec(line)?.[1]
    if (
      sha === undefined ||
      remote === undefined ||
      !["http:", "https:", "ssh:"].includes(remote.protocol)
    )
      continue
    const host = remote.protocol === "ssh:" ? remote.hostname : remote.host
    const repo = remote.pathname
      .slice(1)
      .replace(/\.git\/?$/, "")
      .replace(/\/$/, "")
    if (!repoPattern.test(repo) || integrationKeyOfHost(host) === undefined) continue
    const scheme = remote.protocol === "ssh:" ? "https:" : remote.protocol
    const item = forgeItemRefOf(`${scheme}//${host}/${repo}/commit/${sha}`)
    if (item !== undefined) items.set(item.url, item)
  }
  return [...items.values()]
}

function cliAction(program: string, args: readonly string[], output: string) {
  const [group, verb] = args
  const gh = program === "gh"
  const kind =
    group === "pr" || (!gh && group === "pulls")
      ? "pull-request"
      : group === "issue" || (!gh && group === "issues")
        ? "issue"
        : undefined
  const { values, flags, positionals } = options(args.slice(!gh && group === "comment" ? 1 : 2))
  if (["--web", "--edit-last", "--delete-last", "--disable-auto"].some((flag) => flags.has(flag)))
    return
  const create = verb === "create" && kind !== undefined
  const merge = gh && group === "pr" && verb === "merge"
  if (
    merge &&
    (flags.has("--auto") || /queued|auto.merge|merge queue|already merged/i.test(output))
  )
    return
  const comment = gh
    ? kind !== undefined && (verb === "comment" || (group === "pr" && verb === "review"))
    : group === "comment"
  if (!create && !merge && !comment) return
  const action: Action = create
    ? kind === "issue"
      ? "issue_opened"
      : "pull_request_opened"
    : merge
      ? "merged"
      : "commented"
  const [operand] = positionals
  const explicit = operand === undefined || create ? undefined : forgeItemRefOf(operand)
  const selector = create ? undefined : operand?.replace(/^#/, "")
  const number = selector !== undefined && numberPattern.test(selector) ? selector : undefined
  if (!gh && comment && explicit === undefined && number === undefined) return
  const repoOption = values.get("--repo") ?? values.get("-R")
  const repoParts = repoOption?.split("/")
  const repo = repoParts?.slice(-2).join("/")
  const host = repoParts?.length === 3 ? repoParts[0] : gh ? githubHost : undefined
  const printed = singleItem(
    resultItems(output).filter(
      (item) =>
        (kind === undefined || item.kind === kind) &&
        (explicit === undefined || explicit.url === item.url) &&
        (number === undefined || item.forge.number === Number(number)) &&
        (repo === undefined || item.forge.repo.toLowerCase() === repo.toLowerCase())
    )
  )
  if (printed !== undefined || explicit !== undefined) return { action, item: printed ?? explicit }
  if (!gh || kind === undefined || create) return
  const named = [...output.matchAll(/(?:^|\s)([\w.-]+\/[\w.-]+)#([1-9]\d*)\b/g)].flatMap(
    ([, name, id]) => {
      if (
        name === undefined ||
        (number !== undefined && id !== number) ||
        (repo !== undefined && name.toLowerCase() !== repo.toLowerCase())
      )
        return []
      const item = itemAt(host ?? githubHost, name, kind, id)
      return item === undefined ? [] : [item]
    }
  )
  return {
    action,
    item:
      singleItem(named) ??
      (repo === undefined || host === undefined ? undefined : itemAt(host, repo, kind, number))
  }
}

function shellActions(command: string, output: string) {
  const { commands, complete } = simpleCommands(command.trim())
  const last = commands.at(-1)
  // An aggregate zero cannot attest to individual operations in a list,
  // pipeline, background job or conditional. A leading cd && is safe.
  if (
    !complete ||
    last === undefined ||
    !["", "\n"].includes(last.separator) ||
    !commands
      .slice(0, -1)
      .every(({ args, separator }) => args[0] === "cd" && args.length === 2 && separator === "&&")
  )
    return []
  if (last.args.some((arg) => ["!", "--help", "-h", "--version", "-V", "--dry-run"].includes(arg)))
    return []
  const { args } = withoutPrefixes(last.args)
  const [bin, ...rest] = args
  const program = base(bin)
  if (program === "git" && rest[0] === "push" && !rest.includes("-n"))
    return pushItems(output).map((item) => ({ action: "pushed" as const, item }))
  const found =
    program === "gh" && rest[0] === "api"
      ? apiAction(rest.slice(1), output)
      : program === "gh" || program === "tea"
        ? cliAction(program, rest, output)
        : undefined
  return found === undefined ? [] : [found]
}

function mcpActions(name: string, input: Schema.JsonObject, output: string) {
  const tool = isMcp(name) ?? ""
  const action =
    tool === "issue_write" && input.method === "create" ? "issue_opened" : tools.get(tool)
  if (
    action === undefined ||
    output.trim() === "" ||
    (tool === "pull_request_review_write" &&
      !(
        input.method === "submit_pending" ||
        (input.method === "create" && input.event !== undefined)
      ))
  )
    return []
  const json = jsonObject(output.trim())
  const response = json._tag === "Some" ? json.value : undefined
  const result = object(response?.result) ? response.result : response
  if (
    response?.error ||
    response?.isError === true ||
    result?.error ||
    result?.isError === true ||
    result?.merged === false ||
    /^(?:error\b|failed\b|This call was not allowed|Codex could not complete)/i.test(output.trim())
  )
    return []
  const repo =
    typeof input.owner === "string" && typeof input.repo === "string"
      ? `${input.owner}/${input.repo}`
      : undefined
  const selector = input.pullNumber ?? input.issue_number
  const expectedNumber =
    typeof selector === "number" || typeof selector === "string" ? Number(selector) : undefined
  const printed = singleItem(
    resultItems(output).filter(
      (item) =>
        integrationKeyOfHost(new URL(item.url).host)?.provider === "github" &&
        (selector === undefined || item.forge.number === expectedNumber) &&
        (tool !== "pull_request_review_write" || item.kind === "pull-request") &&
        (tool !== "add_issue_comment" || item.kind !== "commit") &&
        itemKinds[action].includes(item.kind) &&
        (repo === undefined || item.forge.repo.toLowerCase() === repo.toLowerCase())
    )
  )
  if (printed !== undefined) return [{ action, item: printed }]
  // Creation can supply the new number in its result. For merge, GitHub
  // returns a merge SHA and boolean, so the request supplies the PR number.
  const kind = action === "issue_opened" ? "issue" : "pull-request"
  const reviewSubmitted =
    tool === "pull_request_review_write" &&
    /^(?:pull request review submitted successfully|pending pull request review successfully submitted)$/i.test(
      typeof result?.message === "string" ? result.message : output.trim()
    )
  const number =
    (action === "merged" && result?.merged === true) || reviewSubmitted
      ? input.pullNumber
      : action.endsWith("_opened")
        ? result?.number
        : undefined
  return repo === undefined ? [] : [{ action, item: itemAt(githubHost, repo, kind, number) }]
}

const contentText = (block: ToolCallContent) =>
  block.type === "content" && block.content.type === "text" ? block.content.text : ""

/** Folds the two drivers' updates in transcript order, then recognizes completed calls. */
export class PointerActions {
  private readonly calls = new Map<ToolCallId, { update: ToolCallUpdate; output: string }>()

  add(update: ToolCallUpdate) {
    const prior = this.calls.get(update.toolCallId)
    const name = update.name ?? prior?.update.name
    if (name !== "Bash" && name !== "shell" && (name == null || isMcp(name) === undefined)) return
    this.calls.set(update.toolCallId, {
      update: { ...prior?.update, ...update },
      output: update.content?.map(contentText).join("") ?? prior?.output ?? ""
    })
  }

  chunk(id: ToolCallId, content: ToolCallContent) {
    const call = this.calls.get(id)
    if (call?.update.name === "shell") call.output += contentText(content)
  }

  get result(): PointerAction[] {
    const found: PointerAction[] = []
    for (const { update, output } of this.calls.values()) {
      const { name, rawInput, rawOutput, status, toolCallId } = update
      if (
        status !== "completed" ||
        !object(rawInput) ||
        toolCallId.length > maxToolCallIdLength ||
        toolCallId.includes("\0") ||
        !toolCallId.isWellFormed()
      )
        continue
      const shell = name === "Bash" || name === "shell"
      const actions = shell
        ? typeof rawInput.command === "string" &&
          rawInput.run_in_background !== true &&
          (name === "shell" ? shellExitCode(rawOutput) === 0 : typeof rawOutput === "string")
          ? shellActions(
              name === "shell" ? shownCommand(rawInput.command) : rawInput.command,
              typeof rawOutput === "string" ? rawOutput : output
            )
          : []
        : name != null && typeof rawOutput === "string"
          ? mcpActions(name, rawInput, rawOutput)
          : []
      for (const { action, item } of actions)
        if (item !== undefined && itemKinds[action].includes(item.kind))
          found.push({
            action,
            toolCallId,
            link: { kind: item.kind, target: item.url, forge: item.forge }
          })
    }
    return found
  }
}
