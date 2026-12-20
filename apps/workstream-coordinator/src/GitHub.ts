import { CommitSha, type ForgeItemRef, type KnownForgeCheckState } from "@kunkodo/protocol"
import { Effect, type Redacted, Schema } from "effect"
import type { HttpClient } from "effect/http"
import { type ForgeApi, ForgeRequestFailed, makeForgeRequests } from "./ForgeHttp.ts"
import type { ForgeAccess, ForgeConnection, ItemReading } from "./ForgeProvider.ts"
import { makeTrust, repoPath } from "./ForgeProvider.ts"
import type { ForgeComment } from "./ForgeReading.ts"
import {
  combineChecks,
  CommentNumber,
  firstLine,
  fitText,
  ForgeAccount,
  ForgeTime,
  ForgeUser,
  named
} from "./ForgeText.ts"

// GitHub's REST API, at api.github.com, read for the items at github.com
// (events-integrations 0004, 0005, 0010). Each shape asks only for what is
// read, and takes a missing attribution as no actor.

const api = (token: Redacted.Redacted<string>): ForgeApi => ({
  base: "https://api.github.com",
  name: "GitHub",
  token,
  scheme: "Bearer",
  headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }
})

const User = Schema.optionalKey(ForgeUser)

const Issue = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  user: User,
  author_association: Schema.optionalKey(Schema.String),
  closed_by: User
})

const Pull = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  merged: Schema.Boolean,
  merged_by: User,
  head: Schema.Struct({ sha: CommitSha })
})

const Commit = Schema.Struct({
  sha: CommitSha,
  commit: Schema.Struct({ message: Schema.String })
})

const Comment = Schema.Struct({
  id: CommentNumber,
  user: User,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  created_at: ForgeTime,
  author_association: Schema.optionalKey(Schema.String)
})

// A combined status names no one who set a status.
const Statuses = Schema.Struct({
  total_count: Schema.optionalKey(Schema.Int),
  statuses: Schema.Array(
    Schema.Struct({ state: Schema.Literals(["pending", "success", "failure", "error"]) })
  )
})

const CheckRuns = Schema.Struct({
  total_count: Schema.optionalKey(Schema.Int),
  check_runs: Schema.Array(
    Schema.Struct({
      status: Schema.String,
      conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
      app: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ slug: Schema.optionalKey(Schema.String) }))
      )
    })
  )
})

/** A check run's state: not finished is pending; anything but a pass or a skip fails. */
const runState = (status: string, conclusion: string | null | undefined): KnownForgeCheckState => {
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

const perPage = 100

/** The account GitHub's REST API answers `GET /user` with. */
export const githubWhoAmI = (http: HttpClient.HttpClient, token: Redacted.Redacted<string>) =>
  makeForgeRequests(http, api(token)).getJson("/user", ForgeAccount, "the token's user")

export const connectGitHub = (
  http: HttpClient.HttpClient,
  access: ForgeAccess
): ForgeConnection => {
  const requests = makeForgeRequests(http, api(access.token))
  const trust = makeTrust({
    engineerId: access.userId,
    collaborates: (repo, login) =>
      requests.exists(
        `/repos/${repoPath(repo)}/collaborators/${encodeURIComponent(login)}`,
        `whether ${login} collaborates on ${repo}`
      )
  })

  /** Every comment at `path`, each with its address made here from the item. */
  const comments = Effect.fnUntraced(function* (
    repo: string,
    path: string,
    address: (id: number) => string
  ) {
    const all = yield* requests.getAll(
      `${path}?per_page=${perPage}`,
      Schema.Array(Comment),
      (page) => page,
      `the comments on ${repo}`,
      perPage
    )
    const found: Array<ForgeComment> = []
    for (const comment of all) {
      const author = named(comment.user)
      found.push({
        id: String(comment.id),
        // Made from the item, never taken from the answer.
        url: address(comment.id),
        author:
          author === undefined
            ? { login: "ghost", trust: "unvouched" }
            : yield* trust.actor(
                repo,
                author,
                // A comment's association is GitHub's whole answer.
                { association: comment.author_association ?? "NONE" }
              ),
        body: fitText(comment.body ?? ""),
        createdAt: Date.parse(comment.created_at)
      })
    }
    return found
  })

  /** The combined state of the checks on a commit: its statuses and its check runs. */
  const checks = Effect.fnUntraced(function* (repo: string, sha: string) {
    const base = `/repos/${repoPath(repo)}/commits/${sha}`
    const statuses = yield* requests.getAll(
      `${base}/status?per_page=${perPage}`,
      Statuses,
      (page) => page.statuses,
      `the statuses of ${sha}`,
      perPage,
      (page) => page.total_count
    )
    const runs = yield* requests.getAll(
      `${base}/check-runs?per_page=${perPage}`,
      CheckRuns,
      (page) => page.check_runs,
      `the check runs of ${sha}`,
      perPage,
      (page) => page.total_count
    )
    const combined = combineChecks([
      ...statuses.map(({ state }) => ({ state })),
      ...runs.map(({ status, conclusion, app }) => ({
        state: runState(status, conclusion),
        ...(app?.slug === undefined ? {} : { by: `${app.slug}[bot]` })
      }))
    ])
    if (combined === undefined) return undefined
    return {
      state: combined.state,
      ...(combined.by === undefined ? {} : { by: yield* trust.actor(repo, { login: combined.by }) })
    }
  })

  /**
   * Who closed an issue or pull request: its author, as GitHub vouches for
   * them on it; anyone else needs a collaborator's access to close it.
   */
  const closer = Effect.fnUntraced(function* (repo: string, issue: typeof Issue.Type) {
    const who = named(issue.closed_by)
    if (who === undefined) return undefined
    const author = named(issue.user)
    const ownItem =
      author !== undefined &&
      (who.id !== undefined && author.id !== undefined
        ? who.id === author.id
        : who.login.toLowerCase() === author.login.toLowerCase())
    return yield* trust.actor(
      repo,
      who,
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
      const commit = yield* requests.getJson(
        `${repoAt}/commits/${item.forge.sha}`,
        Commit,
        `commit ${item.forge.sha} of ${repo}`
      )
      const commitChecks = yield* checks(repo, commit.sha)
      const said = yield* comments(
        repo,
        `${repoAt}/commits/${commit.sha}/comments`,
        (id) => `${item.url}#commitcomment-${id}`
      )
      return {
        address: item.url,
        title: firstLine(commit.commit.message),
        // GitHub names no one who pushed a commit.
        head: { sha: commit.sha },
        ...(commitChecks === undefined ? {} : { checks: commitChecks }),
        comments: said
      } satisfies ItemReading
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
    const closedBy = issue.state === "closed" ? yield* closer(repo, issue) : undefined
    if (item.kind !== "pull-request") {
      return {
        address: item.url,
        title: fitText(issue.title, 1000),
        state: { value: issue.state, ...(closedBy === undefined ? {} : { by: closedBy }) },
        comments: said
      } satisfies ItemReading
    }
    const pull = yield* requests.getJson(
      `${repoAt}/pulls/${number}`,
      Pull,
      `pull request ${repo}#${number}`
    )
    const mergedBy = named(pull.merged_by)
    const state = pull.merged
      ? {
          value: "merged" as const,
          // Merging needs a collaborator's access.
          ...(mergedBy === undefined
            ? {}
            : { by: yield* trust.actor(repo, mergedBy, { implied: true }) })
        }
      : pull.state === "closed"
        ? { value: "closed" as const, ...(closedBy === undefined ? {} : { by: closedBy }) }
        : { value: "open" as const }
    const headChecks = yield* checks(repo, pull.head.sha)
    return {
      address: item.url,
      title: fitText(pull.title, 1000),
      state,
      // GitHub's REST API names no one who pushed: the commit's author is
      // not the pusher.
      head: { sha: pull.head.sha },
      ...(headChecks === undefined ? {} : { checks: headChecks }),
      comments: said
    } satisfies ItemReading
  })

  return {
    readItem,
    startRound: trust.startRound,
    meter: Effect.sync(requests.meter)
  }
}
