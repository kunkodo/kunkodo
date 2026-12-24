import { jiraWorkflowCommentMarker } from "@kunkodo/protocol"
import {
  ForgeAccountId,
  type ForgeItemRef,
  ForgeLogin,
  maxTextLength,
  type IntegrationKey,
  JiraCloudId,
  type KnownForgeTrust
} from "@kunkodo/protocol"
import { Clock, Effect, Redacted, Schema } from "effect"
import type { HttpClient } from "effect/http"
import {
  type ForgeApi,
  type ForgeFailure,
  type ForgeMeterHolder,
  ForgeRequestFailed,
  makeForgeRequests,
  maxPages
} from "./ForgeHttp.ts"
import type { ForgeConnection, ItemReading } from "./ForgeProvider.ts"
import type { ForgeActor, ForgeComment } from "./ForgeReading.ts"
import { fitText } from "./ForgeText.ts"
import type { JiraSiteToken } from "./ForgeTokens.ts"

// Jira Cloud's REST API v3, read through Atlassian's gateway for the issues
// at a site (evidence-pointers-jira 0013, 0014): Basic auth with the
// account's email and a scoped API token, at
// `https://api.atlassian.com/ex/jira/{cloudId}`. Read only: searches are
// POSTs, but write nothing. Each shape asks only for what is read.

/** The gateway's host, which a loopback origin can stand in for in tests (0016). */
export const atlassianGateway = "api.atlassian.com"

/** The most issue keys in one search: a batch of the round's items. */
export const searchBatch = 100

/** The fields a search asks for: nothing else is read. */
export const searchFields = ["summary", "status", "comment"] as const

/**
 * The site's cloudId was not given and could not be read from its
 * `/_edge/tenant_info`: the engineer gives it.
 */
export class JiraCloudIdUnknown extends Schema.TaggedError<JiraCloudIdUnknown>()(
  "JiraCloudIdUnknown",
  { host: Schema.String }
) {}

/**
 * A time as Jira writes it, as milliseconds: `2026-12-21T10:00:00.000+0000`,
 * or a number, as the bulk changelog's documented example has it, in
 * seconds (`1492070429`) or milliseconds since the epoch.
 */
export const jiraTime = (value: string | number) =>
  typeof value === "number"
    ? Math.abs(value) < 1e11
      ? value * 1000
      : value
    : Date.parse(value.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"))

const JiraTime = Schema.Union([Schema.String, Schema.Finite]).check(
  Schema.makeFilter((value: string | number) => !Number.isNaN(jiraTime(value)) || "Expected a date")
)

/** Someone as Jira names them; any part may be hidden by their privacy settings. */
const User = Schema.Struct({
  accountId: Schema.optionalKey(Schema.String),
  accountType: Schema.optionalKey(Schema.String),
  displayName: Schema.optionalKey(Schema.NullOr(Schema.String))
})
type User = typeof User.Type

const Myself = Schema.Struct({
  accountId: ForgeAccountId,
  displayName: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const TenantInfo = Schema.Struct({ cloudId: JiraCloudId })

const Comment = Schema.Struct({
  // Written into the comment's address: digits only.
  id: Schema.String.check(Schema.isPattern(/^[0-9]{1,30}$/)),
  author: Schema.optionalKey(Schema.NullOr(User)),
  body: Schema.optionalKey(Schema.Unknown),
  created: JiraTime
})

const CommentPage = Schema.Struct({
  comments: Schema.Array(Comment),
  total: Schema.optionalKey(Schema.Int),
  startAt: Schema.optionalKey(Schema.Int)
})

const Status = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  statusCategory: Schema.Struct({ key: Schema.String })
})

const Issue = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  fields: Schema.Struct({
    summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
    status: Schema.optionalKey(Schema.NullOr(Status)),
    comment: Schema.optionalKey(Schema.NullOr(CommentPage))
  })
})
type Issue = typeof Issue.Type

const PageToken = Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000)))

const SearchPage = Schema.Struct({
  issues: Schema.Array(Issue),
  nextPageToken: Schema.optionalKey(PageToken),
  isLast: Schema.optionalKey(Schema.Boolean)
})

const History = Schema.Struct({
  author: Schema.optionalKey(Schema.NullOr(User)),
  created: JiraTime,
  items: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        field: Schema.optionalKey(Schema.String),
        fieldId: Schema.optionalKey(Schema.String),
        to: Schema.optionalKey(Schema.NullOr(Schema.String))
      })
    )
  )
})

const ChangelogPage = Schema.Struct({
  issueChangeLogs: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        issueId: Schema.String,
        changeHistories: Schema.optionalKey(Schema.Array(History))
      })
    )
  ),
  nextPageToken: Schema.optionalKey(PageToken)
})

const AssignableUsers = Schema.Array(
  Schema.Struct({ accountId: Schema.optionalKey(Schema.String) })
)

// Nodes of Atlassian Document Format whose text ends a line.
const blockNodes = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "listItem",
  "rule",
  "tableRow",
  "panel",
  "mediaSingle",
  "blockCard",
  "embedCard"
])

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/**
 * Text with each line's trailing spaces and tabs dropped, at most one empty
 * line in a row, and no blank lines at either end: in one pass, whatever the
 * whitespace.
 */
const tidyLines = (text: string) => {
  const lines: Array<string> = []
  let empty = 0
  for (const line of text.split("\n")) {
    let end = line.length
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--
    if (end === 0) {
      empty++
      continue
    }
    if (lines.length > 0) lines.push(empty > 0 ? "\n\n" : "\n")
    lines.push(line.slice(0, end))
    empty = 0
  }
  return lines.join("").trim()
}

/**
 * The text of a comment's body, in Atlassian Document Format (REST v3): its
 * text, line breaks, mentions and emoji as Jira shows them, and the address
 * of a card, each block on a line of its own. Formatting is dropped. Nested
 * too deep, the rest is left out; and the walk stops once it has twice what
 * is kept, so a body costs time in proportion to what is kept.
 */
export const documentText = (body: unknown): string => {
  if (typeof body === "string") return fitText(tidyLines(body.slice(0, 2 * maxTextLength)))
  const parts: Array<string> = []
  let length = 0
  const said = (value: unknown) => {
    if (typeof value !== "string" || length >= 2 * maxTextLength) return
    const kept = value.slice(0, 2 * maxTextLength - length)
    parts.push(kept)
    length += kept.length
  }
  const walk = (node: unknown, depth: number) => {
    const found = record(node)
    if (found === undefined || depth > 64 || length >= 2 * maxTextLength) return
    const attrs = record(found.attrs)
    switch (found.type) {
      case "text": {
        const marker = length === 0 ? jiraWorkflowCommentMarker(found) : undefined
        if (marker !== undefined) said(`${marker}\n\n`)
        if (marker === undefined || found.text !== "\u200B") said(found.text)
        return
      }
      case "hardBreak":
        return said("\n")
      case "mention":
        return said(attrs?.text)
      case "emoji":
        return said(attrs?.text ?? attrs?.shortName)
      case "inlineCard":
      case "blockCard":
      case "embedCard":
        said(attrs?.url)
        break
      default:
        break
    }
    if (Array.isArray(found.content)) {
      for (const child of found.content) walk(child, depth + 1)
    }
    if (typeof found.type === "string" && blockNodes.has(found.type)) said("\n")
  }
  walk(body, 0)
  return fitText(tidyLines(parts.join("")))
}

/** The display name as a login: Jira's name for someone, kept as the forge's. */
const loginOf = (user: User) => {
  const name = fitText(user.displayName ?? "", 255).trim()
  return Schema.is(ForgeLogin)(name) ? name : user.accountId
}

const api = (
  access: { readonly email: string; readonly token: Redacted.Redacted<string> },
  host: string,
  cloudId: string,
  gateway = `https://${atlassianGateway}`
): ForgeApi => ({
  base: `${gateway}/ex/jira/${encodeURIComponent(cloudId)}`,
  name: host,
  token: Redacted.make(
    Buffer.from(`${access.email}:${Redacted.value(access.token)}`).toString("base64")
  ),
  scheme: "Basic",
  headers: { accept: "application/json" }
})

/** Where a site's requests go: loopback origins for tests (0016), or none. */
export interface JiraOrigins {
  readonly site?: string | undefined
  readonly gateway?: string | undefined
}

/**
 * The account a Jira site's token belongs to, as it is kept: the cloudId,
 * as given or read from the site's `/_edge/tenant_info` (sent no
 * credentials), then `GET /rest/api/3/myself` through the gateway with Basic
 * auth.
 */
export const jiraWhoAmI = Effect.fnUntraced(function* (
  http: HttpClient.HttpClient,
  request: {
    readonly key: IntegrationKey
    readonly token: Redacted.Redacted<string>
    readonly email: string
    readonly cloudId?: string | undefined
  },
  meter: ForgeMeterHolder,
  origins: JiraOrigins
) {
  const { key } = request
  const cloudId =
    request.cloudId ??
    (yield* makeForgeRequests(
      http,
      {
        base: origins.site ?? `https://${key.host}`,
        name: key.host,
        token: undefined,
        scheme: "Basic",
        headers: { accept: "application/json" }
      },
      meter
    )
      .getJson("/_edge/tenant_info", TenantInfo, "the site's cloudId")
      .pipe(
        Effect.map((info) => info.cloudId),
        Effect.catchTag("ForgeRequestFailed", () =>
          Effect.fail(new JiraCloudIdUnknown({ host: key.host }))
        )
      ))
  const myself = yield* makeForgeRequests(
    http,
    api(request, key.host, cloudId, origins.gateway),
    meter
  ).getJson("/rest/api/3/myself", Myself, "the token's user")
  return {
    type: "jira",
    key,
    login: loginOf(myself) ?? myself.accountId,
    accountId: myself.accountId,
    email: request.email,
    cloudId,
    token: request.token
  } satisfies JiraSiteToken
})

/** One result of a search, for one item: a reading, unchanged since kept, or its failure. */
type Found =
  | { readonly type: "reading"; readonly reading: ItemReading; readonly searchedAt: number }
  | { readonly type: "unchanged" }
  | { readonly type: "failed"; readonly failure: ForgeFailure }

/** An issue key, as the item names it. */
const keyOf = (item: ForgeItemRef) => `${item.forge.repo}-${item.forge.number ?? 0}`

const minute = 60_000

/**
 * The most suspects a round reads alone, each by its own search and
 * changelog: the oldest first, so that every suspect is read in turn.
 */
export const maxAlone = 16

/**
 * How long an author's assignability is kept, across rounds: a round cut
 * short by a limit goes on from where it stopped, and a role revoked is seen
 * within it.
 */
export const trustLifetime = 3_600_000

/** A failure of the host's, not of an item's: it ends the round. */
const hostWide = (failure: ForgeFailure) =>
  failure._tag === "ForgeRateLimited" ||
  failure.problem === "refused" ||
  failure.problem === "unreachable"

const notFound = (item: ForgeItemRef) =>
  new ForgeRequestFailed({
    problem: "not_found",
    message: `${item.url} was not found, or the token cannot read it`
  })

/**
 * A connection to a Jira site (evidence-pointers-jira 0013, 0014). Each round
 * reads its issues by one JQL search for each batch of keys, as the first of
 * the batch is read: `key in (…)`, and, for an issue whose reading was kept,
 * `updated` since that reading's search, a minute earlier, since JQL dates
 * are to the minute. An issue the search does not return has not changed.
 * An issue of a batch whose search or changelog failed but for the host is a
 * suspect, read alone in later rounds and never in a batch until it reads
 * well. The status's actor is the author of the change that set it, from a
 * bulk changelog of the issues returned; comments beyond the search's are
 * read from the issue's comment list, every page.
 */
export const connectJira = (
  http: HttpClient.HttpClient,
  access: JiraSiteToken,
  meter: ForgeMeterHolder,
  origins: JiraOrigins
): ForgeConnection => {
  const requests = makeForgeRequests(
    http,
    api(access, access.key.host, access.cloudId, origins.gateway),
    meter
  )
  const name = access.key.host
  /** When the search that read each item's kept reading began. */
  const since = new Map<string, number>()
  let round: ReadonlyArray<ForgeItemRef> = []
  const searched = new Set<string>()
  const results = new Map<string, Found>()
  const assignable = new Map<string, { readonly answer: boolean; readonly at: number }>()
  /** Suspects not read this round, for want of a turn. */
  let deferred = 0
  /**
   * Issues of a batch that failed but for the host, oldest first: each is
   * read alone, never in a batch, until it reads well (evidence-pointers-jira
   * 0013).
   */
  const suspects = new Set<string>()
  /** The suspects this round reads alone. */
  let turns: ReadonlySet<string> = new Set()
  /** Makes an issue a suspect, or moves it to the back of the suspects. */
  const suspect = (url: string) => {
    suspects.delete(url)
    suspects.add(url)
  }

  /**
   * Whether the account can be assigned issues in the project, by Jira's
   * assignable search, which an ordinary token may ask (0014), kept for
   * `trustLifetime` for each project and account. A check Jira refuses, or that fails, affirms
   * nothing; only a limit is the host's.
   */
  const assignableIn = Effect.fnUntraced(function* (project: string, accountId: string) {
    const now = yield* Clock.currentTimeMillis
    const cached = assignable.get(`${project} ${accountId}`)
    if (cached !== undefined && now - cached.at < trustLifetime) return cached.answer
    const query = new URLSearchParams({ accountId, project })
    const answer = yield* requests
      .getJson(
        `/rest/api/3/user/assignable/search?${query}`,
        AssignableUsers,
        `who can be assigned issues in ${project} at ${name}`
      )
      .pipe(
        Effect.map((users) => users.some((user) => user.accountId === accountId)),
        Effect.catchTag("ForgeRequestFailed", () => Effect.succeed(false))
      )
    assignable.set(`${project} ${accountId}`, { answer, at: now })
    return answer
  })

  /**
   * Who someone is to an issue's project (0014): the engineer by the
   * token's account id; vouched for, a person's account (`atlassian`) that
   * can be assigned issues there; anyone else, an app's or a customer's
   * account included, unvouched. None when Jira names no account.
   */
  const actor = Effect.fnUntraced(function* (
    project: string,
    user: User | null | undefined
  ): Effect.fn.Return<ForgeActor | undefined, ForgeFailure> {
    if (user?.accountId === undefined || !Schema.is(ForgeAccountId)(user.accountId))
      return undefined
    const login = loginOf(user)
    if (login === undefined) return undefined
    let trust: KnownForgeTrust = "unvouched"
    if (user.accountId === access.accountId) trust = "engineer"
    else if (user.accountType === "atlassian" && (yield* assignableIn(project, user.accountId)))
      trust = "vouched"
    return { login, trust, accountId: user.accountId }
  })

  /**
   * Every comment of the issue: the search's, or its comment list read whole,
   * page after page from where the last ended. A page that does not start
   * there, a total that changes, or a comment twice fails the reading as
   * incomplete.
   */
  const commentsOf = Effect.fnUntraced(function* (item: ForgeItemRef, issue: Issue) {
    const first = issue.fields.comment
    if (first == null) return []
    const changed = new ForgeRequestFailed({
      problem: "incomplete",
      message: `The comments on ${item.url} changed while they were read`
    })
    const total = first.total ?? first.comments.length
    const ids = new Set<string>()
    const all: Array<typeof Comment.Type> = []
    const take = (page: typeof CommentPage.Type) => {
      if ((page.startAt ?? all.length) !== all.length) return false
      if (page.total !== undefined && page.total !== total) return false
      for (const comment of page.comments) {
        if (ids.has(comment.id)) return false
        ids.add(comment.id)
        all.push(comment)
      }
      return all.length <= total
    }
    if (!take(first)) return yield* changed
    for (let pages = 1; all.length < total; pages++) {
      if (pages === maxPages) {
        return yield* new ForgeRequestFailed({
          problem: "incomplete",
          message: `The comments on ${item.url} have more pages than Kunkodo reads`
        })
      }
      const page = yield* requests.getJson(
        `/rest/api/3/issue/${encodeURIComponent(issue.key)}/comment?startAt=${all.length}&maxResults=100&orderBy=created`,
        CommentPage,
        `the comments on ${item.url}`
      )
      if (page.comments.length === 0 || !take(page)) return yield* changed
    }
    return all
  })

  /**
   * The author of the change that set each issue's status, by issue id, from
   * the issues' changelogs of status changes, every page, oldest first.
   */
  const statusSetters = Effect.fnUntraced(function* (issues: ReadonlyArray<Issue>) {
    const setters = new Map<
      string,
      { readonly at: number; readonly to: string; readonly by?: User }
    >()
    if (issues.length === 0) return setters
    let next: string | undefined
    for (let pages = 0; ; pages++) {
      if (pages === maxPages) {
        return yield* new ForgeRequestFailed({
          problem: "incomplete",
          message: `The changelogs at ${name} have more pages than Kunkodo reads`
        })
      }
      const page = yield* requests.postJson(
        "/rest/api/3/changelog/bulkfetch",
        {
          issueIdsOrKeys: issues.map((issue) => issue.id),
          fieldIds: ["status"],
          maxResults: 1000,
          ...(next === undefined ? {} : { nextPageToken: next })
        },
        ChangelogPage,
        `the status changes at ${name}`
      )
      for (const log of page.issueChangeLogs ?? []) {
        for (const history of log.changeHistories ?? []) {
          const at = jiraTime(history.created)
          for (const change of history.items ?? []) {
            if ((change.fieldId ?? change.field) !== "status" || change.to == null) continue
            const last = setters.get(log.issueId)
            if (last !== undefined && last.at > at) continue
            setters.set(log.issueId, {
              at,
              to: change.to,
              ...(history.author == null ? {} : { by: history.author })
            })
          }
        }
      }
      const after = page.nextPageToken ?? undefined
      if (after !== undefined && after === next) {
        return yield* new ForgeRequestFailed({
          problem: "incomplete",
          message: `The status changes at ${name} named the same page again`
        })
      }
      next = after
      if (next === undefined) break
    }
    return setters
  })

  /** One issue's reading, from the search's answer. */
  const readingOf = Effect.fnUntraced(function* (
    item: ForgeItemRef,
    issue: Issue,
    setter: { readonly to: string; readonly by?: User } | undefined
  ) {
    const project = item.forge.repo
    const comments: Array<ForgeComment> = []
    for (const comment of yield* commentsOf(item, issue)) {
      const author = yield* actor(project, comment.author)
      comments.push({
        id: comment.id,
        // Made from the item, never taken from the answer.
        url: `${item.url}?focusedCommentId=${comment.id}`,
        ...(author === undefined ? {} : { author }),
        body: documentText(comment.body),
        createdAt: jiraTime(comment.created)
      })
    }
    const status = issue.fields.status
    const statusName = status == null ? "" : fitText(status.name, 255).trim()
    // Only the actor of the status the issue is in now.
    const by =
      status != null && setter !== undefined && setter.to === status.id
        ? yield* actor(project, setter.by)
        : undefined
    return {
      address: item.url,
      ...(issue.fields.summary == null ? {} : { title: fitText(issue.fields.summary, 1000) }),
      ...(status == null
        ? {}
        : {
            state: {
              // A status in the `done` category closes the issue.
              value: status.statusCategory.key === "done" ? "closed" : "open",
              ...(statusName === "" ? {} : { status: statusName }),
              ...(by === undefined ? {} : { by })
            }
          }),
      comments
    } satisfies ItemReading
  })

  /**
   * Every page of a search's issues. A page that says more follow but names
   * none, names the same page again, or repeats an issue fails the search as
   * incomplete: issues it left out would read as unchanged.
   */
  const searchAll = Effect.fnUntraced(function* (jql: string, what: string) {
    const incomplete = (why: string) =>
      new ForgeRequestFailed({ problem: "incomplete", message: `${what} ${why}` })
    const issues: Array<Issue> = []
    const ids = new Set<string>()
    let next: string | undefined
    for (let pages = 0; ; pages++) {
      if (pages === maxPages) return yield* incomplete("has more pages than Kunkodo reads")
      const page = yield* requests.postJson(
        "/rest/api/3/search/jql",
        {
          jql,
          fields: searchFields,
          maxResults: searchBatch,
          ...(next === undefined ? {} : { nextPageToken: next })
        },
        SearchPage,
        what
      )
      for (const issue of page.issues) {
        if (ids.has(issue.id)) return yield* incomplete("changed while it was read")
        ids.add(issue.id)
        issues.push(issue)
      }
      if (page.isLast === true) break
      const after = page.nextPageToken ?? undefined
      if (after === undefined) {
        if (page.isLast === false) return yield* incomplete("named no next page")
        break
      }
      if (after === next) return yield* incomplete("named the same page again")
      next = after
    }
    return issues
  })

  /**
   * The JQL for a batch: each issue whose reading was kept only if updated
   * since that reading's search, a minute before, in whole minutes back from
   * now, which needs no time zone and no shared clock.
   */
  const jqlOf = (batch: ReadonlyArray<ForgeItemRef>, now: number) => {
    const groups = new Map<number | undefined, Array<string>>()
    for (const item of batch) {
      const from = since.get(item.url)
      const back = from === undefined ? undefined : Math.ceil((now - from) / minute) + 1
      groups.set(back, [...(groups.get(back) ?? []), keyOf(item)])
    }
    return [...groups]
      .map(([back, keys]) => {
        // Quoted: a project's key can be a word JQL reserves.
        const clause = `key in (${keys.map((issueKey) => `"${issueKey}"`).join(", ")})`
        return back === undefined ? `(${clause})` : `(${clause} AND updated >= "-${back}m")`
      })
      .join(" OR ")
  }

  /**
   * Searches a batch of the round's items once, and keeps what it found of
   * each: a reading, unchanged, or that item's failure. Only a failure of the
   * host's (the token refused, no answer, a limit) fails the search. When the
   * search or the changelog fails otherwise, as Jira's 400 for a key it
   * cannot find, each issue it was for becomes a suspect; a suspect read
   * alone that reads well, found or unchanged, is one no more.
   */
  const search: (batch: ReadonlyArray<ForgeItemRef>) => Effect.Effect<void, ForgeFailure> =
    Effect.fnUntraced(function* (batch: ReadonlyArray<ForgeItemRef>) {
      for (const item of batch) searched.add(item.url)
      const searchedAt = yield* Clock.currentTimeMillis
      const alone = batch.length === 1 ? batch[0] : undefined
      const what = alone === undefined ? `the issues at ${name}` : alone.url
      const answer = yield* searchAll(jqlOf(batch, searchedAt), what).pipe(
        Effect.map((issues) => ({ issues })),
        Effect.catchTag("ForgeRequestFailed", (failure) =>
          hostWide(failure) ? Effect.fail(failure) : Effect.succeed({ failure })
        )
      )
      if ("failure" in answer) {
        const { failure } = answer
        for (const item of batch) {
          suspect(item.url)
          results.set(item.url, {
            type: "failed",
            // Alone, a search Jira refuses names an issue it cannot find.
            failure: alone !== undefined && failure.problem === "invalid" ? notFound(item) : failure
          })
        }
        return
      }
      const byKey = new Map(batch.map((item) => [keyOf(item), item]))
      const found = answer.issues.flatMap((issue) => {
        const item = byKey.get(issue.key.toUpperCase())
        return item === undefined ? [] : [{ item, issue }]
      })
      const setters = yield* statusSetters(found.map(({ issue }) => issue)).pipe(
        Effect.map((byIssue) => ({ byIssue })),
        Effect.catchTag("ForgeRequestFailed", (failure) =>
          hostWide(failure) ? Effect.fail(failure) : Effect.succeed({ failure })
        )
      )
      const returned = new Set<string>()
      // A failure of the host's while reading the issues found: the readings
      // made before it are kept, and it is the rest's, ending the round.
      let halted: ForgeFailure | undefined
      for (const { item, issue } of found) {
        returned.add(item.url)
        if (halted !== undefined) {
          results.set(item.url, { type: "failed", failure: halted })
          continue
        }
        if ("failure" in setters) {
          suspect(item.url)
          results.set(item.url, { type: "failed", failure: setters.failure })
          continue
        }
        const result = yield* readingOf(item, issue, setters.byIssue.get(issue.id)).pipe(
          Effect.map((reading): Found => ({ type: "reading", reading, searchedAt })),
          Effect.catchTag("ForgeRequestFailed", (failure) =>
            Effect.succeed<Found>({ type: "failed", failure })
          ),
          Effect.catchTag("ForgeRateLimited", (failure) =>
            Effect.succeed<Found>({ type: "failed", failure })
          )
        )
        if (result.type === "failed" && hostWide(result.failure)) halted = result.failure
        // A suspect is one no more once its whole reading is made.
        if (result.type === "reading") suspects.delete(item.url)
        else if (suspects.has(item.url) && halted === undefined) suspect(item.url)
        results.set(item.url, result)
      }
      for (const item of batch) {
        if (returned.has(item.url)) continue
        if (since.has(item.url)) {
          // Not updated since its reading was kept: as of this search.
          since.set(item.url, searchedAt)
          suspects.delete(item.url)
          results.set(item.url, { type: "unchanged" })
        } else {
          // Never read, and not found: a suspect, behind the others, read
          // alone from now on.
          suspect(item.url)
          results.set(item.url, { type: "failed", failure: notFound(item) })
        }
      }
    })

  /** Searched readings handed out, awaiting `kept`: when each search began. */
  const handed = new Map<string, number>()

  const readItem = Effect.fn("Jira.readItem")(function* (item: ForgeItemRef) {
    if (!results.has(item.url)) {
      if (suspects.has(item.url)) {
        // A suspect is read alone, in its turn; until then it is not read.
        if (!turns.has(item.url)) {
          deferred += 1
          return undefined
        }
        yield* search([item])
      } else {
        // This one and the next of the round not yet searched, but suspects.
        const rest = round.filter(
          (other) => other.url !== item.url && !searched.has(other.url) && !suspects.has(other.url)
        )
        yield* search([item, ...rest.slice(0, searchBatch - 1)])
      }
    }
    const found = results.get(item.url)
    results.delete(item.url)
    if (found === undefined || found.type === "unchanged") return undefined
    if (found.type === "failed") return yield* found.failure
    handed.set(item.url, found.searchedAt)
    return found.reading
  })

  return {
    readItem,
    deferred: Effect.sync(() => deferred),
    startRound: (items) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        for (const [who, { at }] of assignable) {
          if (now - at >= trustLifetime) assignable.delete(who)
        }
        round = items.filter((item) => item.forge.number !== undefined)
        searched.clear()
        results.clear()
        handed.clear()
        deferred = 0
        const polled = new Set(items.map((item) => item.url))
        for (const url of since.keys()) if (!polled.has(url)) since.delete(url)
        for (const url of suspects) if (!polled.has(url)) suspects.delete(url)
        // The oldest suspects, as many as a round reads alone.
        turns = new Set([...suspects].slice(0, maxAlone))
        requests.forgetAllBut(polled)
      }),
    kept: (item) =>
      Effect.sync(() => {
        const at = handed.get(item.url)
        if (at === undefined) return
        handed.delete(item.url)
        since.set(item.url, at)
      })
  }
}
