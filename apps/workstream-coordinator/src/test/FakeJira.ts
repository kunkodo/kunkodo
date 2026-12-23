import { Clock, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

// A fake of a Jira Cloud site and Atlassian's gateway, as the Coordinator
// sees them: no account, no network. The site answers `/_edge/tenant_info`;
// the gateway, at `/ex/jira/{cloudId}`, answers `myself`, the enhanced JQL
// search, the bulk changelog, an issue's comments and the assignable search,
// in the shapes of Jira's REST v3 description, for Basic auth with an email
// and a token. It reads only the JQL the Coordinator writes:
// `(key in ("…"))` and `(key in ("…") AND updated >= "-Nm")` groups joined by
// `OR`. One core answers both the unit tests' HttpClient and the end-to-end
// tests' loopback listener.

export const jiraCloudId = "11111111-2222-4333-8444-555555555555"

/** Someone, as Jira's `UserDetails` has them. */
export interface JiraUser {
  readonly accountId: string
  readonly displayName?: string
  /** `atlassian`, `app` or `customer`. */
  readonly accountType: string
}

export interface JiraCommentSpec {
  readonly id: string
  /** None: Jira hides who wrote it. */
  readonly author?: JiraUser
  readonly text: string
  readonly adf?: unknown
  readonly createdAt: number
}

export interface JiraIssueSpec {
  readonly id: string
  readonly key: string
  readonly summary: string
  readonly status: { readonly id: string; readonly name: string; readonly category: string }
  readonly comments: ReadonlyArray<JiraCommentSpec>
  readonly updatedAt: number
  /** The status changes, oldest first. */
  readonly history: ReadonlyArray<{
    readonly at: number
    readonly to: string
    readonly author?: JiraUser
  }>
}

export interface JiraAsked {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: unknown
  readonly status: number
}

export interface JiraAnswer {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
}

const time = (millis: number) => new Date(millis).toISOString().replace("Z", "+0000")

/** A comment body in Atlassian Document Format: a paragraph of the text. */
export const document = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }]
})

const userDetails = (user: JiraUser) => ({
  self: `https://api.atlassian.com/user/${user.accountId}`,
  accountId: user.accountId,
  accountType: user.accountType,
  ...(user.displayName === undefined ? {} : { displayName: user.displayName }),
  active: true
})

const ok = (body: unknown): JiraAnswer => ({ status: 200, headers: {}, body })
const refused = (status: number, message: string): JiraAnswer => ({
  status,
  headers: {},
  body: { errorMessages: [message], errors: {} }
})

const issueKeys = (jql: string) => {
  const groups: Array<{ keys: Array<string>; back?: number }> = []
  for (const [, keys, back] of jql.matchAll(
    /\(key in \(([^)]*)\)(?: AND updated >= "-(\d+)m")?\)/g
  )) {
    groups.push({
      keys: keys!.split(",").map((key) => key.trim().replace(/^"|"$/g, "")),
      ...(back === undefined ? {} : { back: Number(back) })
    })
  }
  return groups
}

const commentBody = (comment: JiraCommentSpec) => ({
  id: comment.id,
  self: `https://api.atlassian.com/comment/${comment.id}`,
  ...(comment.author === undefined ? {} : { author: userDetails(comment.author) }),
  body: comment.adf ?? document(comment.text),
  created: time(comment.createdAt),
  updated: time(comment.createdAt)
})

/**
 * A fake Jira site. `accounts` maps `email:token` to the account it signs in
 * as; `issues` are the site's, by key; `assignable` holds `PROJECT accountId`
 * for each account that can be assigned issues there. `state` sets faults: a tenant_info
 * that fails, an assignable search Jira refuses, a changelog that fails for
 * some issues, requests refused with 429, and how many
 * comments and issues a page holds; searches naming a key that answer with
 * an error; changelog times as epoch seconds, as Jira's own example has
 * them; and pages that contradict themselves.
 */
export const fakeJira = (cloudId: string = jiraCloudId) => {
  const accounts = new Map<string, JiraUser>()
  const issues = new Map<string, JiraIssueSpec>()
  const assignable = new Set<string>()
  const asked: Array<JiraAsked> = []
  const state = {
    tenantInfoFails: false,
    assignableRefused: false,
    /** Every so many assignable searches is refused with 429, if set. */
    assignableLimitEvery: 0,
    assignableAsked: 0,
    /** The comment list refuses the token. */
    commentsRefused: false,
    /** Keys a search leaves out without an error, as an issue the token cannot see. */
    hiddenKeys: new Set<string>(),
    /** A bulk changelog naming one of these issue ids answers 500. */
    failingChangelogIds: new Set<string>(),
    /** Requests refused with 429 and `Retry-After`, from the next on. */
    limited: 0,
    retryAfter: 30,
    /** Headers of each 429 in place of `Retry-After`. */
    limitedHeaders: undefined as Readonly<Record<string, string>> | undefined,
    commentsInSearch: 2,
    commentsPerPage: 2,
    issuesPerPage: 50,
    /** Each search naming one of these keys answers with its status. */
    failingKeys: new Map<string, number>(),
    /** Changelog times as epoch seconds, as Jira's example has them. */
    numericChangelogTimes: false,
    /** A search page that says more follow but names no next page. */
    searchEndsEarly: false,
    /** The comment list answers its first page for every page. */
    commentsRepeat: false
  }

  const signedIn = (authorization: string | undefined) => {
    const encoded = /^Basic (.+)$/.exec(authorization ?? "")?.[1]
    return encoded === undefined
      ? undefined
      : accounts.get(Buffer.from(encoded, "base64").toString("utf8"))
  }

  const issueBody = (issue: JiraIssueSpec) => ({
    id: issue.id,
    key: issue.key,
    self: `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/issue/${issue.id}`,
    fields: {
      summary: issue.summary,
      status: {
        id: issue.status.id,
        name: issue.status.name,
        statusCategory: { id: 3, key: issue.status.category, name: issue.status.category }
      },
      comment: {
        comments: issue.comments.slice(0, state.commentsInSearch).map(commentBody),
        maxResults: state.commentsInSearch,
        total: issue.comments.length,
        startAt: 0
      }
    }
  })

  const search = (body: unknown, now: number): JiraAnswer => {
    const { jql, nextPageToken } = (body ?? {}) as { jql?: string; nextPageToken?: string }
    const found: Array<JiraIssueSpec> = []
    const groups = issueKeys(jql ?? "")
    for (const group of groups) {
      for (const key of group.keys) {
        const failing = state.failingKeys.get(key)
        if (failing !== undefined) return refused(failing, "Something went wrong")
      }
    }
    for (const group of groups) {
      for (const key of group.keys) {
        const issue = issues.get(key)
        if (issue === undefined) {
          return refused(400, `An issue with key '${key}' does not exist for field 'key'.`)
        }
        if (state.hiddenKeys.has(key)) continue
        if (group.back !== undefined && issue.updatedAt < now - group.back * 60_000) continue
        found.push(issue)
      }
    }
    const start = nextPageToken === undefined ? 0 : Number(nextPageToken)
    const page = found.slice(start, start + state.issuesPerPage)
    const next = start + state.issuesPerPage
    if (state.searchEndsEarly && next < found.length) {
      return ok({ issues: page.map(issueBody), isLast: false })
    }
    return ok({
      issues: page.map(issueBody),
      ...(next < found.length ? { nextPageToken: String(next), isLast: false } : { isLast: true })
    })
  }

  const changelogs = (body: unknown): JiraAnswer => {
    const { issueIdsOrKeys } = (body ?? {}) as { issueIdsOrKeys?: ReadonlyArray<string> }
    if (issueIdsOrKeys?.some((id) => state.failingChangelogIds.has(id)) === true) {
      return refused(500, "Something went wrong")
    }
    const logs = [...issues.values()]
      .filter((issue) => issueIdsOrKeys?.includes(issue.id) === true)
      .map((issue) => ({
        issueId: issue.id,
        changeHistories: issue.history.map((change, index) => ({
          id: String(index + 1),
          ...(change.author === undefined ? {} : { author: userDetails(change.author) }),
          created: state.numericChangelogTimes ? Math.floor(change.at / 1000) : time(change.at),
          items: [{ field: "status", fieldId: "status", fieldtype: "jira", to: change.to }]
        }))
      }))
    return ok({ issueChangeLogs: logs })
  }

  const answer = (
    method: string,
    url: URL,
    authorization: string | undefined,
    body: unknown,
    now: number
  ): JiraAnswer => {
    if (state.limited > 0) {
      state.limited -= 1
      return {
        status: 429,
        headers: state.limitedHeaders ?? { "retry-after": String(state.retryAfter) },
        body: { errorMessages: ["Rate limit exceeded."] }
      }
    }
    if (url.pathname === "/_edge/tenant_info") {
      if (authorization !== undefined) return refused(400, "No credentials here")
      return state.tenantInfoFails ? refused(404, "Not found") : ok({ cloudId })
    }
    const prefix = `/ex/jira/${cloudId}`
    if (!url.pathname.startsWith(`${prefix}/`)) return refused(404, "Not found")
    const path = url.pathname.slice(prefix.length)
    const user = signedIn(authorization)
    if (user === undefined) return refused(401, "Client must be authenticated")
    if (method === "GET" && path === "/rest/api/3/myself") {
      return ok({ ...userDetails(user), emailAddress: "hidden", timeZone: "Europe/Lisbon" })
    }
    if (method === "POST" && path === "/rest/api/3/search/jql") return search(body, now)
    if (method === "POST" && path === "/rest/api/3/changelog/bulkfetch") return changelogs(body)
    const itemPath = /^\/rest\/api\/3\/issue\/([^/]+)(?:\/(comment|transitions))?$/.exec(path)
    if (itemPath !== null) {
      const issue = issues.get(decodeURIComponent(itemPath[1]!))
      if (issue === undefined) return refused(404, "Issue does not exist")
      if (itemPath[2] === undefined && method === "GET") return ok(issueBody(issue))
      if (itemPath[2] === "transitions") {
        const destination = { id: "3", name: "Done", category: "done" }
        if (method === "GET")
          return ok({
            transitions: [
              {
                id: "21",
                to: { ...destination, statusCategory: { key: destination.category } },
                fields: {}
              }
            ]
          })
        if (
          method === "POST" &&
          (body as { transition?: { id?: string } })?.transition?.id === "21"
        ) {
          issues.set(issue.key, {
            ...issue,
            status: destination,
            updatedAt: now,
            history: [...issue.history, { at: now, to: destination.id, author: user }]
          })
          return { status: 204, headers: {}, body: undefined }
        }
      }
      if (itemPath[2] === "comment" && method === "POST") {
        const adf = (body as { body?: unknown })?.body
        if (adf === undefined) return refused(400, "A comment needs a body")
        const comment = {
          id: String(issue.comments.length + 1000),
          author: user,
          text: "",
          adf,
          createdAt: now
        }
        issues.set(issue.key, { ...issue, updatedAt: now, comments: [...issue.comments, comment] })
        return { status: 201, headers: {}, body: commentBody(comment) }
      }
      if (itemPath[2] === "comment" && method === "GET") {
        if (state.commentsRefused) return refused(401, "Client must be authenticated")
        const startAt = state.commentsRepeat ? 0 : Number(url.searchParams.get("startAt") ?? "0")
        const ordered =
          url.searchParams.get("orderBy") === "-created"
            ? issue.comments.toReversed()
            : issue.comments
        return ok({
          comments: ordered.slice(startAt, startAt + state.commentsPerPage).map(commentBody),
          startAt,
          maxResults: state.commentsPerPage,
          total: issue.comments.length
        })
      }
    }
    if (method === "GET" && path === "/rest/api/3/user/assignable/search") {
      if (state.assignableRefused) return refused(403, "You do not have permission")
      state.assignableAsked += 1
      if (
        state.assignableLimitEvery > 0 &&
        state.assignableAsked % state.assignableLimitEvery === 0
      ) {
        return {
          status: 429,
          headers: { "retry-after": String(state.retryAfter) },
          body: { errorMessages: ["Rate limit exceeded."] }
        }
      }
      const accountId = url.searchParams.get("accountId") ?? ""
      const project = url.searchParams.get("project")
      if (project === null) return refused(400, "A project, issue key or issue id is required")
      return ok(
        assignable.has(`${project} ${accountId}`) ? [{ accountId, accountType: "atlassian" }] : []
      )
    }
    return refused(404, "Not found")
  }

  /** Answers a request and records it. */
  const handle = (
    method: string,
    url: URL,
    authorization: string | undefined,
    body: unknown,
    now: number
  ) => {
    const said = answer(method, url, authorization, body, now)
    asked.push({ method, url: url.href, authorization, body, status: said.status })
    return said
  }

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const sent =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined
        const said = handle(request.method, url, request.headers["authorization"], sent, now)
        return HttpClientResponse.fromWeb(
          request,
          new Response(said.status === 204 ? null : JSON.stringify(said.body), {
            status: said.status,
            headers: { "content-type": "application/json", ...said.headers }
          })
        )
      })
    )
  )

  /** Sets an issue, or changes it: its `updatedAt` is now. */
  const setIssue = (issue: JiraIssueSpec) => {
    issues.set(issue.key, issue)
  }

  return { layer, handle, accounts, issues, assignable, asked, state, setIssue }
}

export type FakeJira = ReturnType<typeof fakeJira>

/** The Basic credentials of an email and a token, as the fake keys its accounts. */
export const credentials = (email: string, token: string) => `${email}:${token}`
