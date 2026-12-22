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
import { isAbsolute } from "node:path"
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

export interface PushObservation {
  readonly toolCallId: ToolCallId
  readonly directories: readonly string[]
  readonly remote?: string
  readonly cwd?: string
}
export type PointerObservation =
  | PointerAction
  | PushObservation
  | { readonly checkoutCandidate: PointerAction; readonly cwd?: string }

export interface ForgeRepository {
  readonly host: string
  readonly repo: string
}

export const matchesRepository = (item: Item, repository: ForgeRepository) =>
  integrationKeyOfHost(new URL(item.url).host)?.host === repository.host &&
  item.forge.repo.toLowerCase() === repository.repo.toLowerCase()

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

function options(args: readonly string[], takingValue = valueOptions) {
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
    const shortMethod = /^-X(.+)$/.exec(arg)?.[1]
    if (shortMethod !== undefined) {
      values.set("-X", shortMethod)
      continue
    }
    const equal = arg.indexOf("=")
    const key = equal === -1 ? arg : arg.slice(0, equal)
    flags.add(key)
    if (equal !== -1) values.set(key, arg.slice(equal + 1))
    else if (takingValue.has(key)) values.set(key, args[++index] ?? "")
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

// Terminal output can decorate the CLI's own confirmation and URL.
const withoutTerminalCodes = (output: string) =>
  // oxlint-disable-next-line no-control-regex -- These are terminal escape sequences.
  output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "")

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
  const plain = withoutTerminalCodes(output)
  if (plain.trimStart().startsWith("[") || plain.trimStart().startsWith("{")) return []
  return [...plain.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)].flatMap(([url]) => {
    const item = forgeItemRefOf(url.replace(/[.,;]+$/, ""))
    return item === undefined ? [] : [item]
  })
}

function apiAction(args: readonly string[], output: string) {
  if (/^\s*\[/.test(output)) return
  const { values, flags, positionals } = options(args)
  const method = (
    values.get("--method") ??
    values.get("-X") ??
    (["-f", "-F", "--field", "--raw-field", "--input"].some((flag) => flags.has(flag))
      ? "POST"
      : "GET")
  ).toUpperCase()
  const [endpoint] = positionals
  const match =
    /^\/?repos\/([\w.-]+\/[\w.-]+|\{owner\}\/\{repo\})\/(pulls|issues)(?:\/([1-9]\d*)\/(comments|reviews|merge))?$/.exec(
      endpoint ?? ""
    )
  if (match === null) return
  const [, repo = "", collection, number, operation] = match
  const kind = collection === "pulls" ? "pull-request" : "issue"
  const sameRepo = (item: Item) =>
    repo === "{owner}/{repo}" || item.forge.repo.toLowerCase() === repo.toLowerCase()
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
      resultItems(output).filter((item) => item.kind === kind && sameRepo(item))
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
              sameRepo(item) &&
              item.forge.number === Number(number)
          )
        ) ?? (kind === "pull-request" ? itemAt(host, repo, kind, number) : undefined)
    }
}

// Shell spelling alone is a candidate. A changed remote-tracking ref must
// corroborate it before this becomes a pointer.
const pushValueOptions = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"])

function pushInvocation(args: readonly string[], changedDirectory: boolean, cwd?: string) {
  if (base(args[0]) !== "git") return
  const folders: string[] = []
  let index = 1
  while (args[index] === "-C" || args[index] === "-c") {
    const option = args[index++]
    const value = args[index++]
    if (value === undefined) return
    if (option === "-C" && value !== "") {
      if (/[$`~*?]/.test(value)) return
      folders.push(value)
    }
  }
  if (args[index] !== "push" || (changedDirectory && !folders.some(isAbsolute))) return
  const rest = args.slice(index + 1)
  if (rest.some((arg) => arg === "--dry-run" || /^-[^-]*n/.test(arg))) return
  const { values, positionals } = options(rest, pushValueOptions)
  const remote = values.get("--repo") ?? positionals[0]
  return {
    directories: folders,
    ...(remote === undefined ? {} : { remote }),
    ...(cwd === undefined ? {} : { cwd })
  }
}

function cliAction(
  program: string,
  args: readonly string[],
  output: string,
  direct: boolean
): { action: Action; item: Item | undefined; needsCheckout?: boolean } | undefined {
  const [group, verb] = args
  const gh = program === "gh"
  const kind =
    group === "pr" || (!gh && group === "pulls")
      ? "pull-request"
      : group === "issue" || (!gh && group === "issues")
        ? "issue"
        : undefined
  const subArgs = args.slice(!gh && group === "comment" ? 1 : 2)
  // gh reuses -d/-m/-r as boolean flags on merge.
  const { values, positionals } = options(
    group === "pr" && verb === "merge"
      ? subArgs.filter((arg) => !["-d", "-m", "-r"].includes(arg))
      : subArgs
  )
  const actualFlags = new Set(args.map((arg) => arg.split("=")[0]))
  if (
    ["-w", "--web", "--edit-last", "--delete-last", "--disable-auto"].some((flag) =>
      actualFlags.has(flag)
    )
  )
    return
  const create = verb === "create" && kind !== undefined
  const merge = gh && group === "pr" && verb === "merge"
  if (merge) {
    const plain = withoutTerminalCodes(output).trim()
    const confirmed =
      plain.length === 0
        ? ["--squash", "--merge", "--rebase", "--admin", "-s", "-m", "-r"].some((flag) =>
            actualFlags.has(flag)
          )
        : /^(?:[✓✔]\s+)?(?:Merged|Squashed and merged|Rebased and merged) pull request [\w.-]+\/[\w.-]+#[1-9]\d*(?:\s|$)/im.test(
            plain
          )
    if (!direct || actualFlags.has("--auto") || !confirmed) return
  }
  const comment = gh
    ? kind !== undefined && (verb === "comment" || (group === "pr" && verb === "review"))
    : group === "comment"
  if (!create && !merge && !comment) return
  if (create && /already exists/i.test(output)) return
  if (!direct && verb === "review") return
  if (
    gh &&
    verb === "review" &&
    !["--approve", "--request-changes", "--comment", "-a", "-r", "-c"].some((flag) =>
      actualFlags.has(flag)
    )
  )
    return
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
  const repoParts = repoOption
    ?.replace(/^https?:\/\//i, "")
    .replace(/\/$/, "")
    .split("/")
  const repo = repoParts?.slice(-2).join("/")
  const host = repoParts?.length === 3 ? repoParts[0] : gh ? githubHost : undefined
  const explicitHost =
    repo === undefined || host === undefined ? undefined : integrationKeyOfHost(host)?.host
  const printed = singleItem(
    resultItems(output).filter(
      (item) =>
        (kind === undefined ||
          item.kind === kind ||
          (gh && group === "issue" && comment && item.kind === "pull-request")) &&
        (explicit === undefined || explicit.url === item.url) &&
        (direct ||
          explicitHost === undefined ||
          integrationKeyOfHost(new URL(item.url).host)?.host === explicitHost) &&
        (number === undefined || item.forge.number === Number(number)) &&
        (repo === undefined || item.forge.repo.toLowerCase() === repo.toLowerCase())
    )
  )
  if (printed !== undefined || (direct && explicit !== undefined))
    return {
      action,
      item: printed ?? explicit,
      needsCheckout: !direct && explicit === undefined && explicitHost === undefined
    }
  if (!direct || !gh || kind === undefined || create) return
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

function shellActions(command: string, output: string, succeeded: boolean, cwd?: string) {
  const { commands, complete } = simpleCommands(command.trim())
  const last = commands.at(-1)
  if (last === undefined) return []
  const direct =
    complete &&
    ["", "\n"].includes(last.separator) &&
    commands
      .slice(0, -1)
      .every(({ args, separator }) => args[0] === "cd" && args.length === 2 && separator === "&&")
  let sawDirectoryChange = false
  const candidates = commands.flatMap(({ args: words, separator }, index) => {
    const { args } = withoutPrefixes(words)
    const program = base(args[0])
    if (["cd", "pushd", "popd"].includes(program)) sawDirectoryChange = true
    if (
      separator === "&" ||
      words.some((arg) => ["!", "--help", "-h", "--version", "-V", "--dry-run"].includes(arg))
    )
      return []
    const push = pushInvocation(args, sawDirectoryChange, cwd)
    return push !== undefined || program === "gh" || program === "tea"
      ? [{ program, args: args.slice(1), push, index, changedDirectory: sawDirectoryChange }]
      : []
  })
  // One forge CLI command can own its printed address. A second forge read
  // or mutation can print a competing address, so leave that call alone.
  const forge = candidates.filter(({ program }) => program === "gh" || program === "tea")
  return candidates.flatMap(
    ({
      program,
      args,
      push,
      index,
      changedDirectory
    }): Array<
      | { push: Omit<PushObservation, "toolCallId"> }
      | {
          action: Action
          item: Item | undefined
          needsCheckout?: boolean
        }
    > => {
      if (push !== undefined) return [{ push }]
      if (!succeeded || forge.length !== 1 || (program === "gh" && args[0] === "api" && !direct))
        return []
      const found =
        program === "gh" && args[0] === "api"
          ? apiAction(args.slice(1), output)
          : cliAction(program, args, output, direct && commands.length === 1)
      if (
        found === undefined ||
        ("needsCheckout" in found && found.needsCheckout && changedDirectory)
      )
        return []
      if (
        !direct &&
        found.item !== undefined &&
        commands.some(
          ({ args: other }, at) =>
            at !== index && other.some((word) => word.includes(found.item?.url ?? ""))
        )
      )
        return []
      return [found]
    }
  )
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

  get observations(): PointerObservation[] {
    const found: PointerObservation[] = []
    for (const { update, output } of this.calls.values()) {
      const { name, rawInput, rawOutput, status, toolCallId } = update
      if (
        !object(rawInput) ||
        toolCallId.length > maxToolCallIdLength ||
        toolCallId.includes("\0") ||
        !toolCallId.isWellFormed()
      )
        continue
      const shell = name === "Bash" || name === "shell"
      const code = shellExitCode(rawOutput)
      const background =
        rawInput.run_in_background === true ||
        (object(rawOutput) && typeof rawOutput.backgroundTaskId === "string")
      const actions = shell
        ? typeof rawInput.command === "string" &&
          !background &&
          (status === "completed" || status === "in_progress") &&
          (code === 0 || code === undefined)
          ? shellActions(
              name === "shell" ? shownCommand(rawInput.command) : rawInput.command,
              typeof rawOutput === "string" ? rawOutput : output,
              status === "completed" &&
                (name === "shell" ? code === 0 : typeof rawOutput === "string"),
              typeof rawInput.cwd === "string" ? rawInput.cwd : undefined
            )
          : []
        : status === "completed" && name != null && typeof rawOutput === "string"
          ? mcpActions(name, rawInput, rawOutput)
          : []
      for (const result of actions) {
        if ("push" in result) found.push({ toolCallId, ...result.push })
        else {
          const { action, item } = result
          if (item !== undefined && itemKinds[action].includes(item.kind)) {
            const pointer = {
              action,
              toolCallId,
              link: { kind: item.kind, target: item.url, forge: item.forge }
            }
            found.push(
              "needsCheckout" in result && result.needsCheckout === true
                ? {
                    checkoutCandidate: pointer,
                    ...(typeof rawInput.cwd === "string" ? { cwd: rawInput.cwd } : {})
                  }
                : pointer
            )
          }
        }
      }
    }
    return found
  }

  get result(): PointerAction[] {
    return this.observations.filter((observation) => "action" in observation)
  }
}
