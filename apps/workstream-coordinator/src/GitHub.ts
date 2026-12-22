import { CommitSha, type ForgeItemRef, type KnownForgeCheckState } from "@kunkodo/protocol"
import { Effect, type Redacted, Schema } from "effect"
import type { HttpClient } from "effect/http"
import {
  type ForgeApi,
  type ForgeMeterHolder,
  ForgeRequestFailed,
  makeForgeRequests
} from "./ForgeHttp.ts"
import type { ForgeConnection, ItemReading } from "./ForgeProvider.ts"
import { makeTrust, repoPath } from "./ForgeProvider.ts"
import type { ForgeHostToken } from "./ForgeTokens.ts"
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

const api = (token: Redacted.Redacted<string>, origin = "https://api.github.com"): ForgeApi => ({
  base: origin,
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
export const githubWhoAmI = (
  http: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  meter: ForgeMeterHolder,
  origin?: string
) =>
  makeForgeRequests(http, api(token, origin), meter).getJson(
    "/user",
    ForgeAccount,
    "the token's user"
  )

export const connectGitHub = (
  http: HttpClient.HttpClient,
  access: ForgeHostToken,
  meter: ForgeMeterHolder,
  origin?: string
): ForgeConnection => {
  const requests = makeForgeRequests(http, api(access.token, origin), meter)
  const trust = makeTrust({
    engineerId: access.userId,
    collaborates: (repo, login) =>
      requests.exists(
        `/repos/${repoPath(repo)}/collaborators/${encodeURIComponent(login)}`,
        `whether an author collaborates on ${repo}`
      )
  })

  /** Every comment at `path`, each with its address made here from the item. */
  const comments = Effect.fnUntraced(function* (
    item: ForgeItemRef,
    path: string,
    address: (id: number) => string
  ) {
    const { repo } = item.forge
    const all = yield* requests.getAll(
      `${path}?per_page=${perPage}`,
      Schema.Array(Comment),
      (page) => page,
      `the comments on ${item.url}`
    )
    const found: Array<ForgeComment> = []
    for (const comment of all) {
      const author = named(comment.user)
      found.push({
        id: String(comment.id),
        // Made from the item, never taken from the answer.
        url: address(comment.id),
        // Nobody named, as for a deleted account: no author (0008). A
        // comment's association is GitHub's whole answer.
        ...(author === undefined
          ? {}
          : { author: yield* trust.actor(repo, author, comment.author_association ?? "NONE") }),
        body: fitText(comment.body ?? ""),
        createdAt: Date.parse(comment.created_at)
      })
    }
    return found
  })

  /**
   * The combined state of the checks on a commit: its statuses and its check
   * runs. Who set them is not said (0010).
   */
  const checks = Effect.fnUntraced(function* (item: ForgeItemRef, sha: string) {
    const base = `/repos/${repoPath(item.forge.repo)}/commits/${sha}`
    const statuses = yield* requests.getAll(
      `${base}/status?per_page=${perPage}`,
      Statuses,
      (page) => page.statuses,
      `the statuses of ${item.url}`,
      (page) => page.total_count
    )
    const runs = yield* requests.getAll(
      `${base}/check-runs?per_page=${perPage}`,
      CheckRuns,
      (page) => page.check_runs,
      `the check runs of ${item.url}`,
      (page) => page.total_count
    )
    const state = combineChecks([
      ...statuses.map((status) => status.state),
      ...runs.map(({ status, conclusion }) => runState(status, conclusion))
    ])
    return state === undefined ? undefined : { state }
  })

  /**
   * Who closed or merged an issue or pull request, and their trust by the
   * same rule as anyone's: when they opened it, GitHub's association of the
   * item's author is theirs.
   */
  const actorOf = Effect.fnUntraced(function* (
    repo: string,
    issue: typeof Issue.Type,
    who: ReturnType<typeof named>
  ) {
    if (who === undefined) return undefined
    const author = named(issue.user)
    const ownItem =
      author !== undefined &&
      who.id !== undefined &&
      author.id !== undefined &&
      who.id === author.id
    return yield* trust.actor(repo, who, ownItem ? issue.author_association : undefined)
  })

  const readItem = Effect.fn("GitHub.readItem")(function* (item: ForgeItemRef) {
    const { repo } = item.forge
    const repoAt = `/repos/${repoPath(repo)}`
    if (item.kind === "commit" && item.forge.sha !== undefined) {
      const commit = yield* requests.getJson(
        `${repoAt}/commits/${item.forge.sha}`,
        Commit,
        `commit ${item.forge.sha} of ${repo}`,
        item.url
      )
      const commitChecks = yield* checks(item, commit.sha)
      const said = yield* comments(
        item,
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
    const issue = yield* requests.getJson(
      `${repoAt}/issues/${number}`,
      Issue,
      `${repo}#${number}`,
      item.url
    )
    const said = yield* comments(
      item,
      `${repoAt}/issues/${number}/comments`,
      (id) => `${item.url}#issuecomment-${id}`
    )
    if (item.kind !== "pull-request") {
      const closedBy =
        issue.state === "closed" ? yield* actorOf(repo, issue, named(issue.closed_by)) : undefined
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
      `pull request ${repo}#${number}`,
      item.url
    )
    // Only the actor of the state it is in now.
    const value: "open" | "closed" | "merged" = pull.merged ? "merged" : pull.state
    const by =
      value === "merged"
        ? yield* actorOf(repo, issue, named(pull.merged_by))
        : value === "closed"
          ? yield* actorOf(repo, issue, named(issue.closed_by))
          : undefined
    const state = { value, ...(by === undefined ? {} : { by }) }
    const headChecks = yield* checks(item, pull.head.sha)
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
    startRound: (items: ReadonlyArray<ForgeItemRef>) =>
      Effect.andThen(
        Effect.sync(() => requests.forgetAllBut(new Set(items.map((item) => item.url)))),
        trust.startRound
      ),
    kept: () => Effect.void,
    deferred: Effect.succeed(0)
  }
}
