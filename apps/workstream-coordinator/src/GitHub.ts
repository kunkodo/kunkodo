import { CommitSha, type ForgeItemRef, type KnownForgeCheckState } from "@kunkodo/protocol"
import { Effect, type Redacted, Schema } from "effect"
import type { HttpClient } from "effect/http"
import { type ForgeApi, ForgeRequestFailed, makeForgeRequests } from "./ForgeHttp.ts"
import type { ForgeAccess, ForgeConnection, ItemReading } from "./ForgeProvider.ts"
import { makeTrust, repoPath } from "./ForgeProvider.ts"
import type { ForgeActor, ForgeComment } from "./ForgeReading.ts"
import {
  combineChecks,
  CommentNumber,
  firstLine,
  fitText,
  ForgeTime,
  ForgeUser
} from "./ForgeText.ts"

// GitHub's REST API, at api.github.com, read for the items at github.com
// (events-integrations 0004, 0005).

const api = (token: Redacted.Redacted<string>): ForgeApi => ({
  base: "https://api.github.com",
  name: "GitHub",
  token,
  scheme: "Bearer",
  headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }
})

const User = Schema.NullOr(ForgeUser)

const Issue = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  user: User,
  author_association: Schema.optionalKey(Schema.String),
  closed_by: Schema.optionalKey(User)
})

const Pull = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  merged: Schema.Boolean,
  merged_by: Schema.optionalKey(User),
  head: Schema.Struct({ sha: CommitSha })
})

const Commit = Schema.Struct({
  sha: CommitSha,
  commit: Schema.Struct({ message: Schema.String }),
  author: User
})

const Comment = Schema.Struct({
  id: CommentNumber,
  user: User,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  created_at: ForgeTime,
  author_association: Schema.optionalKey(Schema.String)
})

const Statuses = Schema.Struct({
  statuses: Schema.Array(
    Schema.Struct({
      state: Schema.Literals(["pending", "success", "failure", "error"]),
      creator: User
    })
  )
})

const CheckRuns = Schema.Struct({
  check_runs: Schema.Array(
    Schema.Struct({
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ slug: Schema.String })))
    })
  )
})

/** A check run's state: not finished is pending; anything but a pass or a skip fails. */
const runState = (status: string, conclusion: string | null): KnownForgeCheckState => {
  if (status !== "completed") return "pending"
  switch (conclusion) {
    case "success":
    case "neutral":
    case "skipped":
      return "success"
    case "failure":
    case "timed_out":
    case "action_required":
    case "startup_failure":
      return "failure"
    default:
      // Cancelled, stale, or a conclusion GitHub adds later.
      return "error"
  }
}

const pageSize = 100
const maxPages = 10

/** The login GitHub's REST API answers `GET /user` with. */
export const githubWhoAmI = (http: HttpClient.HttpClient, token: Redacted.Redacted<string>) =>
  makeForgeRequests(http, api(token))
    .getJson("/user", ForgeUser, "the token's user")
    .pipe(Effect.map(({ value }) => value.login))

export const connectGitHub = (
  http: HttpClient.HttpClient,
  access: ForgeAccess
): ForgeConnection => {
  const requests = makeForgeRequests(http, api(access.token))
  const trust = makeTrust({
    engineer: access.login,
    collaborates: (repo, login) =>
      requests.exists(
        `/repos/${repoPath(repo)}/collaborators/${encodeURIComponent(login)}`,
        `whether ${login} collaborates on ${repo}`
      )
  })

  const actor = Effect.fnUntraced(function* (
    repo: string,
    login: string,
    how?: { readonly association?: string; readonly implied?: boolean }
  ) {
    return { login, trust: yield* trust.trustOf(repo, login, how) } satisfies ForgeActor
  })

  /** Every page of comments at `path`, oldest first, each with its address made here. */
  const comments = Effect.fnUntraced(function* (
    repo: string,
    path: string,
    address: (id: number) => string
  ) {
    const found: Array<ForgeComment> = []
    let fresh = false
    for (let page = 1; page <= maxPages; page++) {
      const answer = yield* requests.getJson(
        `${path}?per_page=${pageSize}&page=${page}`,
        Schema.Array(Comment),
        `the comments on ${repo}`
      )
      fresh ||= answer.fresh
      for (const comment of answer.value) {
        found.push({
          id: String(comment.id),
          // Made from the item, never taken from the answer.
          url: address(comment.id),
          author:
            comment.user === null
              ? { login: "ghost", trust: "unvouched" }
              : yield* actor(
                  repo,
                  comment.user.login,
                  // A comment's association is GitHub's whole answer.
                  { association: comment.author_association ?? "NONE" }
                ),
          body: fitText(comment.body ?? ""),
          createdAt: Date.parse(comment.created_at)
        })
      }
      if (answer.value.length < pageSize) break
    }
    return { comments: found, fresh }
  })

  /** The combined state of the checks on a commit: its statuses and its check runs. */
  const checks = Effect.fnUntraced(function* (repo: string, sha: string) {
    const base = `/repos/${repoPath(repo)}/commits/${sha}`
    const statuses = yield* requests.getJson(
      `${base}/status?per_page=${pageSize}`,
      Statuses,
      `the statuses of ${sha}`
    )
    const runs = yield* requests.getJson(
      `${base}/check-runs?per_page=${pageSize}`,
      CheckRuns,
      `the check runs of ${sha}`
    )
    const combined = combineChecks([
      ...statuses.value.statuses.map(({ state, creator }) => ({
        state,
        ...(creator === null ? {} : { by: creator.login })
      })),
      ...runs.value.check_runs.map(({ status, conclusion, app }) => ({
        state: runState(status, conclusion),
        ...(app === undefined || app === null ? {} : { by: `${app.slug}[bot]` })
      }))
    ])
    const fresh = statuses.fresh || runs.fresh
    if (combined === undefined) return { fresh }
    return {
      fresh,
      checks: {
        state: combined.state,
        ...(combined.by === undefined ? {} : { by: yield* actor(repo, combined.by) })
      }
    }
  })

  /** The commit, and who wrote it, where GitHub knows them. */
  const commit = Effect.fnUntraced(function* (
    repo: string,
    sha: string,
    author?: { readonly login: string; readonly association?: string }
  ) {
    const found = yield* requests.getJson(
      `/repos/${repoPath(repo)}/commits/${sha}`,
      Commit,
      `commit ${sha} of ${repo}`
    )
    const login = found.value.author?.login
    const how =
      author !== undefined && login?.toLowerCase() === author.login.toLowerCase()
        ? author.association === undefined
          ? {}
          : { association: author.association }
        : {}
    return {
      fresh: found.fresh,
      sha: found.value.sha,
      title: firstLine(found.value.commit.message),
      ...(login === undefined ? {} : { by: yield* actor(repo, login, how) })
    }
  })

  /**
   * Who closed an issue or pull request: its author, as GitHub vouches for
   * them on it; anyone else needs a collaborator's access to close it.
   */
  const closer = (repo: string, issue: typeof Issue.Type) =>
    Effect.gen(function* () {
      const login = issue.closed_by?.login
      if (login === undefined) return undefined
      const ownItem = login.toLowerCase() === issue.user?.login.toLowerCase()
      return yield* actor(
        repo,
        login,
        ownItem
          ? issue.author_association === undefined
            ? {}
            : { association: issue.author_association }
          : { implied: true }
      )
    })

  const readItem = Effect.fn("GitHub.readItem")(function* (item: ForgeItemRef) {
    const { repo } = item.forge
    const repoAt = `/repos/${repoPath(repo)}`
    if (item.kind === "commit" && item.forge.sha !== undefined) {
      const found = yield* commit(repo, item.forge.sha)
      const found_checks = yield* checks(repo, found.sha)
      const said = yield* comments(
        repo,
        `${repoAt}/commits/${found.sha}/comments`,
        (id) => `${item.url}#commitcomment-${id}`
      )
      const reading: ItemReading = {
        address: item.url,
        title: found.title,
        head: { sha: found.sha, ...(found.by === undefined ? {} : { by: found.by }) },
        ...(found_checks.checks === undefined ? {} : { checks: found_checks.checks }),
        comments: said.comments
      }
      return { reading, fresh: found.fresh || found_checks.fresh || said.fresh }
    }
    const number = item.forge.number
    if (number === undefined) {
      return yield* new ForgeRequestFailed({
        problem: "unexpected",
        message: `${item.url} names no item Kunkodo reads`
      })
    }
    const issue = yield* requests.getJson(`${repoAt}/issues/${number}`, Issue, `${repo}#${number}`)
    const said = yield* comments(
      repo,
      `${repoAt}/issues/${number}/comments`,
      (id) => `${item.url}#issuecomment-${id}`
    )
    const closedBy = issue.value.state === "closed" ? yield* closer(repo, issue.value) : undefined
    if (item.kind !== "pull-request") {
      const reading: ItemReading = {
        address: item.url,
        title: fitText(issue.value.title, 1000),
        state: {
          value: issue.value.state,
          ...(closedBy === undefined ? {} : { by: closedBy })
        },
        comments: said.comments
      }
      return { reading, fresh: issue.fresh || said.fresh }
    }
    const pull = yield* requests.getJson(
      `${repoAt}/pulls/${number}`,
      Pull,
      `pull request ${repo}#${number}`
    )
    const mergedBy = pull.value.merged_by?.login
    const state = pull.value.merged
      ? {
          value: "merged" as const,
          // Merging needs a collaborator's access.
          ...(mergedBy === undefined ? {} : { by: yield* actor(repo, mergedBy, { implied: true }) })
        }
      : pull.value.state === "closed"
        ? { value: "closed" as const, ...(closedBy === undefined ? {} : { by: closedBy }) }
        : { value: "open" as const }
    const opener = issue.value.user
    const head = yield* commit(
      repo,
      pull.value.head.sha,
      opener === null
        ? undefined
        : {
            login: opener.login,
            ...(issue.value.author_association === undefined
              ? {}
              : { association: issue.value.author_association })
          }
    )
    const headChecks = yield* checks(repo, head.sha)
    const reading: ItemReading = {
      address: item.url,
      title: fitText(pull.value.title, 1000),
      state,
      head: { sha: head.sha, ...(head.by === undefined ? {} : { by: head.by }) },
      ...(headChecks.checks === undefined ? {} : { checks: headChecks.checks }),
      comments: said.comments
    }
    return {
      reading,
      fresh: issue.fresh || said.fresh || pull.fresh || head.fresh || headChecks.fresh
    }
  })

  return {
    readItem,
    startRound: trust.startRound,
    meter: Effect.sync(requests.meter)
  }
}
