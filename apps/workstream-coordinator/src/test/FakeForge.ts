import { Clock, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

// A fake of GitHub's and a Gitea's REST APIs, as the Coordinator's HttpClient
// sees them: no account, no network. Each address answers what a test set,
// with an ETag of its own, and 304 to a request that names it.

export interface Answer {
  readonly status?: number
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
}

export interface Asked {
  readonly url: string
  readonly authorization: string | undefined
  readonly status: number
}

export const githubApi = "https://api.github.com"
export const giteaApi = (host: string) => `https://${host}/api/v1`

/**
 * A fake forge. `tokens` maps each token it takes to its user's login.
 * `answers` maps an address, with its query, to what it says; an address with
 * none set is not found. `limitedUntil`, when set, has every request refused
 * for the rate limit until then; `remaining` counts down with each answer
 * that is not a 304, as GitHub's limit does.
 */
export const fakeForge = () => {
  const tokens = new Map<string, string>()
  const answers = new Map<string, Answer>()
  const asked: Array<Asked> = []
  const state: { remaining: number; limitedUntil: number | undefined; pollInterval?: number } = {
    remaining: 5000,
    limitedUntil: undefined
  }

  const answer = (url: URL, headers: Readonly<Record<string, string>>, now: number): Answer => {
    const authorization = headers["authorization"]
    const token = authorization?.replace(/^(Bearer|token) /, "")
    if (token === undefined || !tokens.has(token)) {
      return { status: 401, body: { message: "Bad credentials" } }
    }
    const limits = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-reset": String(Math.floor((state.limitedUntil ?? now + 3_600_000) / 1000))
    }
    if (state.limitedUntil !== undefined && now < state.limitedUntil) {
      return {
        status: 403,
        body: { message: "API rate limit exceeded" },
        headers: { ...limits, "x-ratelimit-remaining": "0" }
      }
    }
    const path = `${url.origin}${url.pathname}${url.search}`
    if (url.pathname.endsWith("/user") && !url.pathname.includes("/repos/")) {
      return { body: { login: tokens.get(token) } }
    }
    const found = answers.get(path) ?? { status: 404, body: { message: "Not Found" } }
    return {
      ...found,
      headers: {
        ...limits,
        ...(state.pollInterval === undefined
          ? {}
          : { "x-poll-interval": String(state.pollInterval) }),
        ...found.headers
      }
    }
  }

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const said = answer(url, request.headers, now)
        const status = said.status ?? 200
        const body = said.body === undefined ? null : JSON.stringify(said.body)
        const etag = body === null ? undefined : `"${hash(body)}"`
        const unchanged =
          status === 200 && etag !== undefined && request.headers["if-none-match"] === etag
        if (!unchanged && status !== 401) state.remaining = Math.max(0, state.remaining - 1)
        const headers: Record<string, string> = {
          ...said.headers,
          ...(said.headers?.["x-ratelimit-remaining"] === undefined
            ? { "x-ratelimit-remaining": String(state.remaining) }
            : {}),
          ...(etag === undefined || status !== 200 ? {} : { etag })
        }
        asked.push({
          url: url.href,
          authorization: request.headers["authorization"],
          status: unchanged ? 304 : status
        })
        return HttpClientResponse.fromWeb(
          request,
          unchanged
            ? new Response(null, { status: 304, headers })
            : new Response(status === 204 ? null : body, { status, headers })
        )
      })
    )
  )

  return { layer, tokens, answers, asked, state }
}

export type FakeForge = ReturnType<typeof fakeForge>

const hash = (text: string) => {
  let value = 0
  for (let index = 0; index < text.length; index++) {
    value = (Math.imul(value, 31) + text.charCodeAt(index)) | 0
  }
  return (value >>> 0).toString(16)
}

const iso = (millis: number) => new Date(millis).toISOString()

/** A GitHub pull request, as a test describes it. */
export interface GitHubPull {
  readonly repo: string
  readonly number: number
  readonly title?: string
  readonly state?: "open" | "closed"
  readonly merged?: boolean
  readonly mergedBy?: string
  readonly closedBy?: string
  readonly author?: string
  readonly association?: string
  readonly head?: string
  readonly headAuthor?: string
  readonly statuses?: ReadonlyArray<{ readonly state: string; readonly creator?: string }>
  readonly checkRuns?: ReadonlyArray<{
    readonly status: string
    readonly conclusion: string | null
    readonly app?: string
  }>
  readonly comments?: ReadonlyArray<{
    readonly id: number
    readonly login: string
    readonly body: string
    readonly createdAt: number
    readonly association: string
    readonly htmlUrl?: string
  }>
  /** Logins the collaborator check answers 204 for. */
  readonly collaborators?: ReadonlyArray<string>
}

/** Sets what GitHub answers about a pull request, at every address the adapter reads. */
export const setGitHubPull = (forge: FakeForge, pull: GitHubPull) => {
  const repo = `${githubApi}/repos/${pull.repo}`
  const head = pull.head ?? "a".repeat(40)
  const author = pull.author ?? "opener"
  forge.answers.set(`${repo}/pulls/${pull.number}`, {
    body: {
      title: pull.title ?? "A pull request",
      state: pull.state ?? "open",
      merged: pull.merged ?? false,
      merged_by: pull.mergedBy === undefined ? null : { login: pull.mergedBy },
      head: { sha: head },
      html_url: "https://example.com/not-this"
    }
  })
  forge.answers.set(`${repo}/issues/${pull.number}`, {
    body: {
      title: pull.title ?? "A pull request",
      state: pull.state ?? "open",
      user: { login: author },
      author_association: pull.association ?? "NONE",
      closed_by: pull.closedBy === undefined ? null : { login: pull.closedBy },
      pull_request: {}
    }
  })
  forge.answers.set(`${repo}/issues/${pull.number}/comments?per_page=100&page=1`, {
    body: (pull.comments ?? []).map((comment) => ({
      id: comment.id,
      user: { login: comment.login },
      body: comment.body,
      created_at: iso(comment.createdAt),
      author_association: comment.association,
      html_url: comment.htmlUrl ?? `https://github.com/${pull.repo}/pull/${pull.number}`
    }))
  })
  forge.answers.set(`${repo}/commits/${head}`, {
    body: {
      sha: head,
      commit: { message: "A commit\n\nWith a body." },
      author: pull.headAuthor === undefined ? null : { login: pull.headAuthor }
    }
  })
  forge.answers.set(`${repo}/commits/${head}/status?per_page=100`, {
    body: {
      state: "pending",
      statuses: (pull.statuses ?? []).map(({ state, creator }) => ({
        state,
        creator: creator === undefined ? null : { login: creator }
      }))
    }
  })
  forge.answers.set(`${repo}/commits/${head}/check-runs?per_page=100`, {
    body: {
      total_count: pull.checkRuns?.length ?? 0,
      check_runs: (pull.checkRuns ?? []).map(({ status, conclusion, app }) => ({
        status,
        conclusion,
        app: app === undefined ? null : { slug: app }
      }))
    }
  })
  for (const login of pull.collaborators ?? []) {
    forge.answers.set(`${repo}/collaborators/${login}`, { status: 204 })
  }
}

/** A Gitea issue, as a test describes it. */
export interface GiteaIssue {
  readonly host: string
  readonly repo: string
  readonly number: number
  readonly title?: string
  readonly state?: "open" | "closed"
  readonly author?: string
  readonly closedBy?: string
  readonly comments?: ReadonlyArray<{
    readonly id: number
    readonly login: string
    readonly body: string
    readonly createdAt: number
  }>
  readonly collaborators?: ReadonlyArray<string>
}

/** Sets what a Gitea answers about an issue. */
export const setGiteaIssue = (forge: FakeForge, issue: GiteaIssue) => {
  const repo = `${giteaApi(issue.host)}/repos/${issue.repo}`
  forge.answers.set(`${repo}/issues/${issue.number}`, {
    body: {
      title: issue.title ?? "An issue",
      state: issue.state ?? "open",
      user: { login: issue.author ?? "opener" }
    }
  })
  forge.answers.set(`${repo}/issues/${issue.number}/comments`, {
    body: (issue.comments ?? []).map((comment) => ({
      id: comment.id,
      user: { login: comment.login },
      body: comment.body,
      created_at: iso(comment.createdAt),
      html_url: `https://elsewhere.example/${comment.id}`
    }))
  })
  forge.answers.set(`${repo}/issues/${issue.number}/timeline?limit=50&page=1`, {
    body: issue.closedBy === undefined ? [] : [{ type: "close", user: { login: issue.closedBy } }]
  })
  for (const login of issue.collaborators ?? []) {
    forge.answers.set(`${repo}/collaborators/${login}`, { status: 204 })
  }
}
