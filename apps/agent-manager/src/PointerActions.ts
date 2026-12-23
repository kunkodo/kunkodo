import {
  type ForgeItemRef,
  forgeItemRefOf,
  githubHost,
  integrationKeyOfHost,
  type JiraSites,
  maxToolCallIdLength,
  noJiraSites,
  PointerEntryInput,
  readJiraIssueKey,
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

export interface PushObservation {
  readonly toolCallId: ToolCallId
  readonly directories: readonly string[]
  readonly remote?: string
  readonly cwd?: string
}
export type PointerObservation =
  | PointerAction
  | PushObservation
  | {
      readonly checkoutCandidate: PointerAction
      readonly cwd?: string
      readonly directoryChanges: readonly string[]
    }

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

// Atlassian's MCP server, under the names it is installed by (Claude's
// connector included), and the Jira actions it writes with
// (evidence-pointers-jira 0013).
const isAtlassianMcp = (name: string) =>
  /^mcp__(?:atlassian|atlassian-mcp-server|claude_ai_atlassian)__(\w+)$/i.exec(name)?.[1]

// Atlassian's supported tools name `createJiraIssue` and
// `addOrEditJiraIssueComment`; `addCommentToJiraIssue` is the older name.
const atlassianTools = new Map<string, Action>([
  ["createJiraIssue", "issue_opened"],
  ["addCommentToJiraIssue", "commented"],
  ["addOrEditJiraIssueComment", "commented"]
])

/** Whether a call names a comment of its own to edit: an edit is no new comment. */
const editsComment = (input: Schema.JsonObject) =>
  ["commentId", "comment_id", "commentID"].some((field) => {
    const value = input[field]
    return (typeof value === "string" && value.trim() !== "") || typeof value === "number"
  })

const isKnownMcp = (name: string) => isMcp(name) !== undefined || isAtlassianMcp(name) !== undefined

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

const literalDirectory = (value: string) =>
  value !== "" && !value.startsWith("-") && !/[$`~*?[\]{}]/.test(value)

function pushInvocation(args: readonly string[], directories: readonly string[], cwd?: string) {
  if (base(args[0]) !== "git") return
  const folders = [...directories]
  let index = 1
  while (args[index] === "-C" || args[index] === "-c") {
    const option = args[index++]
    const value = args[index++]
    if (value === undefined) return
    if (option === "-C" && value !== "") {
      if (!literalDirectory(value)) return
      folders.push(value)
    }
  }
  if (args[index] !== "push") return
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
  const direct = complete && commands.length === 1 && ["", "\n"].includes(last.separator)
  let directories: readonly string[] | undefined = []
  let forgeCommands = 0
  const candidates = commands.flatMap(({ args: words, separator, nested }, index) => {
    const { args } = withoutPrefixes(words)
    const program = base(args[0])
    const forge = program === "gh" || program === "tea"
    // Even a command with an unknown directory can print a competing address.
    if (forge) forgeCommands++
    if (nested) return []
    const previous = commands[index - 1]?.separator
    const here = directories
    if (program === "cd") {
      const path = args[1]
      directories =
        complete &&
        here !== undefined &&
        words[0] === "cd" &&
        args.length === 2 &&
        path !== undefined &&
        literalDirectory(path) &&
        separator === "&&" &&
        previous !== "||" &&
        previous !== "|" &&
        previous !== "|&"
          ? [...here, path]
          : undefined
      return []
    }
    if (
      program === "pushd" ||
      program === "popd" ||
      (here?.length && ["||", ";", "\n", "&"].includes(separator))
    )
      directories = undefined
    // Past a directory change that cannot be followed, only a forge command
    // that names its own repository can still be attributed (below).
    if (
      (here === undefined && !forge) ||
      separator === "&" ||
      words.some((arg) => ["!", "--help", "-h", "--version", "-V", "--dry-run"].includes(arg))
    )
      return []
    // env can change the directory without the command itself naming it.
    if (
      base(words[0]) === "env" &&
      words
        .slice(1, words.length - args.length)
        .some((arg) => arg === "-C" || arg === "--chdir" || arg.startsWith("--chdir="))
    )
      return []
    const push = here === undefined ? undefined : pushInvocation(args, here, cwd)
    return push !== undefined || forge
      ? [{ program, args: args.slice(1), push, index, directoryChanges: here }]
      : []
  })
  return candidates.flatMap(
    ({
      program,
      args,
      push,
      index,
      directoryChanges
    }): Array<
      | { push: Omit<PushObservation, "toolCallId"> }
      | {
          action: Action
          item: Item | undefined
          needsCheckout?: boolean
          directoryChanges?: readonly string[]
        }
    > => {
      if (push !== undefined) return [{ push }]
      if (!succeeded || forgeCommands !== 1 || (program === "gh" && args[0] === "api" && !direct))
        return []
      const found =
        program === "gh" && args[0] === "api"
          ? apiAction(args.slice(1), output)
          : cliAction(program, args, output, direct)
      if (found === undefined) return []
      // In a directory that cannot be followed, a command that needs the
      // checkout's repository names nothing certain.
      if (
        directoryChanges === undefined &&
        "needsCheckout" in found &&
        found.needsCheckout === true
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
      return [{ ...found, ...(directoryChanges === undefined ? {} : { directoryChanges }) }]
    }
  )
}

/** A Jira issue's key, as `KEY-12`, upper case; none if it is not one. */
const jiraKey = (value: unknown) => {
  if (typeof value !== "string") return undefined
  const found = readJiraIssueKey(value.trim())
  return found === undefined ? undefined : `${found.project}-${found.number}`
}

/**
 * The site a call names in its `cloudId`, which Atlassian's server also takes
 * as the site's host or address: one under atlassian.net, or one the engineer
 * added. A cloudId alone names none.
 */
const siteOf = (cloudId: unknown, sites: JiraSites) => {
  if (typeof cloudId !== "string") return undefined
  const text = cloudId.trim()
  const host = /^https?:\/\//i.test(text) && URL.canParse(text) ? new URL(text).host : text
  const key = integrationKeyOfHost(host, sites)
  return key?.provider === "jira" ? key.host : undefined
}

/** Whether a result says, as Jira does, that the call failed. */
const jiraFailed = (record: Schema.JsonObject | undefined) => {
  if (record === undefined) return false
  const messages = record.errorMessages
  const errors = record.errors
  return (
    (Array.isArray(messages) && messages.length > 0) ||
    (object(errors) && Object.keys(errors).length > 0) ||
    record.error !== undefined ||
    record.isError === true
  )
}

/** What one part of a call or its result says of the issue: its site, key or id. */
interface IssueClaim {
  readonly site?: string
  readonly key?: string
  readonly id?: string
}

/**
 * The issue an address names: a Jira issue's browse address, a site's REST
 * address of an issue (or of one of its comments), or the gateway's, which
 * names no site. Undefined when it names no Jira issue; null when it names
 * something else at a forge, which contradicts the call.
 */
const claimOfAddress = (address: string, sites: JiraSites): IssueClaim | null | undefined => {
  if (!URL.canParse(address)) return undefined
  const item = forgeItemRefOf(address, sites)
  if (item !== undefined) {
    if (item.forge.provider !== "jira") return null
    return { site: new URL(item.url).host, key: `${item.forge.repo}-${item.forge.number}` }
  }
  const url = new URL(address)
  const rest = /^(?:\/ex\/jira\/[^/]+)?\/rest\/api\/[23]\/issue\/([^/]+)/.exec(url.pathname)
  if (rest === null) return undefined
  const host = url.host.toLowerCase()
  const site = host === "api.atlassian.com" ? undefined : siteOf(host, sites)
  if (host !== "api.atlassian.com" && site === undefined) return null
  const ref = decodeURIComponent(rest[1]!)
  const key = jiraKey(ref)
  return {
    ...(site === undefined ? {} : { site }),
    ...(key !== undefined ? { key } : /^\d+$/.test(ref) ? { id: ref } : {})
  }
}

/** The issue a request names in `issueIdOrKey`: a key, an id, or an address. */
const claimOfRequest = (value: unknown, sites: JiraSites): IssueClaim | null | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined
  const text = value.trim()
  const key = jiraKey(text)
  if (key !== undefined) return { key }
  if (/^\d+$/.test(text)) return { id: text }
  return claimOfAddress(text, sites) ?? null
}

/**
 * A Jira issue opened or commented on through Atlassian's MCP server
 * (evidence-pointers-jira 0013). Every part of the call and its result that
 * names the issue is compared: the request's `issueIdOrKey` (a key, an id or
 * an address) and `cloudId`, the result's key, its addresses and its `self`
 * addresses (a site's REST address, or the gateway's, which names no site).
 * Any two that disagree on the site, the key or the id give nothing; so does
 * a result that reports a failure, a call that edits a comment it names, and
 * a result that shows nothing was made (no id, key, `commentId` or `self`)
 * and names no issue address. Only at an atlassian.net site or one of `sites`,
 * which the engineer added.
 */
function atlassianActions(
  tool: string,
  input: Schema.JsonObject,
  output: string,
  sites: JiraSites
) {
  const action = atlassianTools.get(tool)
  if (action === undefined || output.trim() === "" || editsComment(input)) return []
  const json = jsonObject(output.trim())
  if (json._tag === "None") return []
  const response = json.value
  const result = object(response.result) ? response.result : response
  if (jiraFailed(response) || jiraFailed(result)) return []
  const made = ["id", "key", "self", "commentId"].some(
    (field) => typeof result[field] === "string" || typeof result[field] === "number"
  )
  const claims: Array<IssueClaim> = []
  const asked = siteOf(input.cloudId, sites)
  if (asked !== undefined) claims.push({ site: asked })
  if (action === "commented") {
    const requested = claimOfRequest(input.issueIdOrKey, sites)
    if (requested === null) return []
    if (requested !== undefined) claims.push(requested)
  }
  let addressed = false
  for (const record of new Set([result, response])) {
    if (action === "issue_opened" && record.key !== undefined) {
      const key = jiraKey(record.key)
      if (key === undefined) return []
      claims.push({ key })
    }
    for (const field of ["url", "webUrl", "browseUrl", "htmlUrl", "html_url", "self"]) {
      const target = record[field]
      if (typeof target !== "string") continue
      const claim = claimOfAddress(target, sites)
      if (claim === null) return []
      if (claim === undefined) continue
      if (field !== "self" && claim.key !== undefined) addressed = true
      claims.push(claim)
    }
  }
  const one = (part: keyof IssueClaim) => {
    const values = new Set(
      claims.flatMap((claim) => (claim[part] === undefined ? [] : [claim[part]]))
    )
    return values.size > 1 ? null : [...values][0]
  }
  const site = one("site")
  const key = one("key")
  if (site === null || key === null || one("id") === null) return []
  if (site === undefined || key === undefined || (!made && !addressed)) return []
  const item = forgeItemRefOf(`https://${site}/browse/${key}`, sites)
  return item === undefined ? [] : [{ action, item }]
}

function mcpActions(name: string, input: Schema.JsonObject, output: string, sites: JiraSites) {
  const atlassian = isAtlassianMcp(name)
  if (atlassian !== undefined) return atlassianActions(atlassian, input, output, sites)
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
  /** The Jira sites the engineer added: only a call that `namesJira` needs them. */
  sites: JiraSites = noJiraSites

  get namesJira() {
    return [...this.calls.values()].some(
      ({ update: { name } }) => name != null && isAtlassianMcp(name) !== undefined
    )
  }

  add(update: ToolCallUpdate) {
    const prior = this.calls.get(update.toolCallId)
    const name = update.name ?? prior?.update.name
    if (name !== "Bash" && name !== "shell" && (name == null || !isKnownMcp(name))) return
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
          ? mcpActions(name, rawInput, rawOutput, this.sites)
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
                    directoryChanges: result.directoryChanges ?? [],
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
