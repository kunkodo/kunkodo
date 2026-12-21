import { Clock, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

// A fake of GitHub's and a Gitea's REST APIs, as the Coordinator's HttpClient
// sees them: no account, no network. Each address answers what a test set,
// in the shapes of the providers' documented examples, with an ETag of its
// own and 304 to a request that names it. Lists are paged with `Link`
// headers, as both providers page them.

export interface Answer {
  readonly status?: number
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
  /** An answer whose body never ends. */
  readonly hangs?: boolean
}

export interface Asked {
  readonly url: string
  readonly authorization: string | undefined
  /** Whether it was asked with `If-None-Match`. */
  readonly conditional: boolean
  readonly status: number
}

export const githubApi = "https://api.github.com"
export const giteaApi = (host: string) => `https://${host}/api/v1`

/** An account as both providers document a user: more than Kunkodo reads. */
export const account = (login: string, id: number) => ({
  login,
  id,
  node_id: `U_${id}`,
  avatar_url: `https://avatars.example/${id}`,
  type: login.endsWith("[bot]") ? "Bot" : "User",
  site_admin: false
})

/**
 * A fake forge. `tokens` maps each token it takes to its account. `answers`
 * maps an address, with its query, to what it says; `route` answers what
 * `answers` does not; anything else is not found. `before` runs as a request
 * arrives, for a test to act between two requests.
 *
 * Limits, as GitHub's: `remaining` counts down with each answer that is not a
 * 304; at 0 every request is refused until `resetAt`. `secondary` refuses
 * that many requests for a secondary limit, with `remaining` left.
 */
export const fakeForge = () => {
  const tokens = new Map<string, { readonly login: string; readonly id: number }>()
  const answers = new Map<string, Answer>()
  const asked: Array<Asked> = []
  const state: {
    remaining: number
    resetAt: number
    secondary: number
    secondaryRetryAfter?: number
    pollInterval?: number
    route?: (url: string) => Answer | undefined
    before?: (url: string) => Effect.Effect<void>
    /** Requests being answered now, and the most at once. */
    inFlight: number
    mostInFlight: number
  } = { remaining: 5000, resetAt: 3_600_000, secondary: 0, inFlight: 0, mostInFlight: 0 }

  const answer = (url: URL, headers: Readonly<Record<string, string>>, now: number): Answer => {
    const authorization = headers["authorization"]
    const token = authorization?.replace(/^(Bearer|token) /, "")
    const owner = token === undefined ? undefined : tokens.get(token)
    if (owner === undefined) {
      return { status: 401, body: { message: "Bad credentials" } }
    }
    const limits = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-reset": String(Math.floor(state.resetAt / 1000))
    }
    if (state.remaining === 0 && now < state.resetAt) {
      return {
        status: 403,
        body: { message: "API rate limit exceeded for user ID 1." },
        headers: { ...limits, "x-ratelimit-remaining": "0" }
      }
    }
    if (state.secondary > 0) {
      state.secondary -= 1
      return {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
        headers: {
          ...limits,
          ...(state.secondaryRetryAfter === undefined
            ? {}
            : { "retry-after": String(state.secondaryRetryAfter) })
        }
      }
    }
    const path = `${url.origin}${url.pathname}${url.search}`
    if (url.pathname.endsWith("/user") && !url.pathname.includes("/repos/")) {
      return { body: account(owner.login, owner.id), headers: limits }
    }
    const found = answers.get(path) ??
      state.route?.(path) ?? { status: 404, body: { message: "Not Found" } }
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
        state.inFlight += 1
        state.mostInFlight = Math.max(state.mostInFlight, state.inFlight)
        if (state.before !== undefined) yield* state.before(url.href)
        const now = yield* Clock.currentTimeMillis
        const said = answer(url, request.headers, now)
        const status = said.status ?? 200
        const body = said.body === undefined ? null : JSON.stringify(said.body)
        // Over the body alone, as GitHub's.
        const etag = body === null ? undefined : `"${hash(body)}"`
        const unchanged =
          status === 200 && etag !== undefined && request.headers["if-none-match"] === etag
        if (!unchanged && status !== 401 && state.remaining > 0) state.remaining -= 1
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
          conditional: request.headers["if-none-match"] !== undefined,
          status: unchanged ? 304 : status
        })
        if (said.hangs === true) {
          // Headers now, and a body that never ends.
          return HttpClientResponse.fromWeb(
            request,
            new Response(new ReadableStream({ start: () => {} }), { status, headers })
          )
        }
        return HttpClientResponse.fromWeb(
          request,
          unchanged
            ? new Response(null, { status: 304, headers })
            : new Response(status === 204 ? null : body, { status, headers })
        )
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            state.inFlight -= 1
          })
        )
      )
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

/**
 * Sets a list at `first` (an address with a query), paged `perPage` at a
 * time: the first page at `first`, the next at `first&page=2` and so on,
 * each naming the next in a `Link` header. `wrap` makes a page's body from
 * its items, for a list inside an object.
 */
export const setPages = <Item>(
  forge: FakeForge,
  first: string,
  items: ReadonlyArray<Item>,
  perPage: number,
  wrap: (page: ReadonlyArray<Item>) => unknown = (page) => page
) => {
  const count = Math.max(1, Math.ceil(items.length / perPage))
  const at = (page: number) => (page === 1 ? first : `${first}&page=${page}`)
  for (let page = 1; page <= count; page++) {
    forge.answers.set(at(page), {
      body: wrap(items.slice((page - 1) * perPage, page * perPage)),
      headers:
        page < count ? { link: `<${at(page + 1)}>; rel="next", <${at(count)}>; rel="last"` } : {}
    })
  }
}

/** A comment, as a test describes it. */
export interface CommentSpec {
  readonly id: number
  /** Null for a deleted account: the forge names nobody. */
  readonly login: string | null
  readonly userId?: number
  readonly body: string
  readonly createdAt: number
  readonly association?: string
  readonly htmlUrl?: string
}

/** A GitHub pull request, as a test describes it. */
export interface GitHubPull {
  readonly repo: string
  readonly number: number
  readonly title?: string
  readonly state?: "open" | "closed"
  readonly merged?: boolean
  readonly mergedBy?: { readonly login: string; readonly id: number }
  readonly closedBy?: { readonly login: string; readonly id: number }
  readonly author?: { readonly login: string; readonly id: number }
  readonly association?: string
  readonly head?: string
  /** The head commit's author: an account, `{}` when the email names none, or null. */
  readonly headAuthor?:
    | { readonly login: string; readonly id: number }
    | Record<string, never>
    | null
  readonly statuses?: ReadonlyArray<{ readonly state: string; readonly context?: string }>
  readonly checkRuns?: ReadonlyArray<{
    readonly status: string
    readonly conclusion: string | null
    /** The app's slug; an app without one when null. */
    readonly app?: string | null
  }>
  readonly comments?: ReadonlyArray<CommentSpec>
  /** Logins the collaborator check answers 204 for. */
  readonly collaborators?: ReadonlyArray<string>
}

/** Sets what GitHub answers about a commit's checks. */
export const setGitHubChecks = (
  forge: FakeForge,
  repo: string,
  sha: string,
  statuses: GitHubPull["statuses"] = [],
  checkRuns: GitHubPull["checkRuns"] = []
) => {
  const at = `${githubApi}/repos/${repo}/commits/${sha}`
  setPages(
    forge,
    `${at}/status?per_page=100`,
    statuses.map(({ state, context }, index) => ({
      url: `${githubApi}/repos/${repo}/statuses/${sha}`,
      avatar_url: "https://avatars.example/ci",
      id: index + 1,
      node_id: `S_${index + 1}`,
      state,
      description: "Build",
      target_url: "https://ci.example/build",
      context: context ?? `ci/${index + 1}`,
      created_at: iso(0),
      updated_at: iso(0)
    })),
    100,
    (page) => ({
      state: "pending",
      statuses: page,
      sha,
      total_count: statuses.length,
      commit_url: at,
      url: `${at}/status`
    })
  )
  setPages(
    forge,
    `${at}/check-runs?per_page=100`,
    checkRuns.map(({ status, conclusion, app }, index) => ({
      id: index + 1,
      head_sha: sha,
      name: `check ${index + 1}`,
      status,
      conclusion,
      app:
        app === undefined
          ? null
          : app === null
            ? { id: 9, name: "An app", owner: account("someone", 9) }
            : { id: 9, slug: app, name: app, owner: account("someone", 9) }
    })),
    100,
    (page) => ({ total_count: checkRuns.length, check_runs: page })
  )
}

/** Sets what GitHub answers about a pull request, at every address the adapter reads. */
export const setGitHubPull = (forge: FakeForge, pull: GitHubPull) => {
  const repo = `${githubApi}/repos/${pull.repo}`
  const head = pull.head ?? "a".repeat(40)
  const author = pull.author ?? { login: "opener", id: 50 }
  forge.answers.set(`${repo}/pulls/${pull.number}`, {
    body: {
      number: pull.number,
      title: pull.title ?? "A pull request",
      state: pull.state ?? "open",
      user: account(author.login, author.id),
      merged: pull.merged ?? false,
      merged_by:
        pull.mergedBy === undefined ? null : account(pull.mergedBy.login, pull.mergedBy.id),
      head: { label: "a:b", ref: "b", sha: head },
      html_url: "https://example.com/not-this"
    }
  })
  forge.answers.set(`${repo}/issues/${pull.number}`, {
    body: {
      number: pull.number,
      title: pull.title ?? "A pull request",
      state: pull.state ?? "open",
      user: account(author.login, author.id),
      author_association: pull.association ?? "NONE",
      closed_by:
        pull.closedBy === undefined ? null : account(pull.closedBy.login, pull.closedBy.id),
      pull_request: { url: `${repo}/pulls/${pull.number}` }
    }
  })
  setPages(
    forge,
    `${repo}/issues/${pull.number}/comments?per_page=100`,
    (pull.comments ?? []).map((comment) => ({
      id: comment.id,
      node_id: `C_${comment.id}`,
      user:
        comment.login === null ? null : account(comment.login, comment.userId ?? 1000 + comment.id),
      body: comment.body,
      created_at: iso(comment.createdAt),
      updated_at: iso(comment.createdAt),
      author_association: comment.association ?? "NONE",
      html_url: comment.htmlUrl ?? `https://github.com/${pull.repo}/pull/${pull.number}`
    })),
    100
  )
  forge.answers.set(`${repo}/commits/${head}`, {
    body: {
      sha: head,
      commit: {
        author: { name: "Someone", email: "someone@example.com", date: iso(0) },
        message: "A commit\n\nWith a body."
      },
      author:
        pull.headAuthor === undefined
          ? null
          : pull.headAuthor !== null && "login" in pull.headAuthor
            ? account(pull.headAuthor.login, pull.headAuthor.id)
            : pull.headAuthor
    }
  })
  setGitHubChecks(forge, pull.repo, head, pull.statuses, pull.checkRuns)
  for (const login of pull.collaborators ?? []) {
    forge.answers.set(`${repo}/collaborators/${login}`, { status: 204 })
  }
}

/** A Gitea issue or pull request, as a test describes it. */
export interface GiteaItem {
  readonly host: string
  readonly repo: string
  readonly number: number
  readonly pull?: boolean
  readonly title?: string
  readonly state?: "open" | "closed"
  readonly merged?: boolean
  readonly mergedBy?: { readonly login: string; readonly id: number }
  readonly author?: { readonly login: string; readonly id: number }
  readonly head?: string
  /** The timeline: closes and pushes, oldest first. */
  readonly timeline?: ReadonlyArray<{
    readonly type: string
    readonly login: string
    readonly id: number
  }>
  readonly statuses?: ReadonlyArray<{
    readonly status: string
    readonly creator?: { readonly login: string; readonly id: number }
  }>
  readonly comments?: ReadonlyArray<CommentSpec>
  readonly collaborators?: ReadonlyArray<string>
}

/** Sets what a Gitea answers about an issue or pull request. */
export const setGiteaItem = (forge: FakeForge, item: GiteaItem) => {
  const repo = `${giteaApi(item.host)}/repos/${item.repo}`
  const author = item.author ?? { login: "opener", id: 50 }
  const head = item.head ?? "c".repeat(40)
  forge.answers.set(`${repo}/issues/${item.number}`, {
    body: {
      id: 900 + item.number,
      number: item.number,
      title: item.title ?? "An issue",
      state: item.state ?? "open",
      user: account(author.login, author.id),
      ...(item.pull === true ? { pull_request: { merged: item.merged ?? false } } : {})
    }
  })
  if (item.pull === true) {
    forge.answers.set(`${repo}/pulls/${item.number}`, {
      body: {
        number: item.number,
        title: item.title ?? "An issue",
        state: item.state ?? "open",
        merged: item.merged ?? false,
        merged_by:
          item.mergedBy === undefined ? null : account(item.mergedBy.login, item.mergedBy.id),
        head: { label: "b", ref: "b", sha: head }
      }
    })
    setPages(
      forge,
      `${repo}/commits/${head}/status?limit=50`,
      (item.statuses ?? []).map(({ status, creator }, index) => ({
        id: index + 1,
        status,
        target_url: "https://ci.example/build",
        description: "Build",
        context: `ci/${index + 1}`,
        creator: creator === undefined ? null : account(creator.login, creator.id),
        created_at: iso(0)
      })),
      50,
      (page) => ({
        state: "pending",
        sha: head,
        total_count: item.statuses?.length ?? 0,
        statuses: page
      })
    )
  }
  forge.answers.set(`${repo}/issues/${item.number}/comments`, {
    body: (item.comments ?? []).map((comment) => ({
      id: comment.id,
      user:
        comment.login === null ? null : account(comment.login, comment.userId ?? 1000 + comment.id),
      body: comment.body,
      created_at: iso(comment.createdAt),
      updated_at: iso(comment.createdAt),
      html_url: `https://elsewhere.example/${comment.id}`
    }))
  })
  setPages(
    forge,
    `${repo}/issues/${item.number}/timeline?limit=50`,
    (item.timeline ?? []).map(({ type, login, id }, index) => ({
      id: index + 1,
      type,
      user: account(login, id),
      created_at: iso(0)
    })),
    50
  )
  for (const login of item.collaborators ?? []) {
    forge.answers.set(`${repo}/collaborators/${login}`, { status: 204 })
  }
}
