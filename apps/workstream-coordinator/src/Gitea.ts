import { CommitSha, type ForgeItemRef, type KnownForgeCheckState } from "@kunkodo/protocol"
import { Effect, type Redacted, Schema } from "effect"
import type { HttpClient } from "effect/http"
import {
  type ForgeApi,
  type ForgeMeterHolder,
  ForgeRequestFailed,
  makeForgeRequests
} from "./ForgeHttp.ts"
import type { ForgeConnection, ForgeIdentity, ItemReading } from "./ForgeProvider.ts"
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

// A Gitea's API, at `/api/v1` of its host, read for the items there
// (events-integrations 0004, 0005, 0010). Forgejo has the same API. The token
// needs `read:user` (for "who am I"), `read:repository` and `read:issue`.

const api = (
  host: string,
  token: Redacted.Redacted<string>,
  origin = `https://${host}`
): ForgeApi => ({
  base: `${origin}/api/v1`,
  name: host,
  token,
  scheme: "token",
  headers: { accept: "application/json" }
})

const User = Schema.optionalKey(ForgeUser)

const Issue = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  user: User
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
  body: Schema.String,
  created_at: ForgeTime
})

const Status = Schema.Struct({
  total_count: Schema.optionalKey(Schema.Int),
  statuses: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        status: Schema.Literals(["pending", "success", "error", "failure", "warning", "skipped"]),
        creator: User
      })
    )
  )
})

const TimelineEvent = Schema.Struct({ type: Schema.String, user: User })

/** A warning or a skip does not fail a commit on Gitea. */
const statusState = (
  status: (typeof Status.Type.statuses & {})[number]["status"]
): KnownForgeCheckState => (status === "warning" || status === "skipped" ? "success" : status)

const perPage = 50

/** The account a Gitea answers `GET /api/v1/user` with: it needs `read:user`. */
export const giteaWhoAmI = (
  http: HttpClient.HttpClient,
  host: string,
  token: Redacted.Redacted<string>,
  meter: ForgeMeterHolder,
  origin?: string
) =>
  makeForgeRequests(http, api(host, token, origin), meter).getJson(
    "/user",
    ForgeAccount,
    "the token's user"
  )

export const connectGitea = (
  http: HttpClient.HttpClient,
  access: ForgeHostToken,
  meter: ForgeMeterHolder,
  origin?: string
): ForgeConnection => {
  const requests = makeForgeRequests(http, api(access.key.host, access.token, origin), meter)
  const trust = makeTrust({
    engineerId: access.userId,
    collaborates: (repo, login) =>
      requests.exists(
        `/repos/${repoPath(repo)}/collaborators/${encodeURIComponent(login)}`,
        `whether an author collaborates on ${repo}`
      )
  })

  /** The comments, every page, as any list. */
  const comments = Effect.fnUntraced(function* (item: ForgeItemRef, number: number) {
    const { repo } = item.forge
    const answer = yield* requests.getAll(
      `/repos/${repoPath(repo)}/issues/${number}/comments`,
      Schema.Array(Comment),
      (page) => page,
      `the comments on ${item.url}`
    )
    const found: Array<ForgeComment> = []
    for (const comment of answer) {
      const author = named(comment.user)
      found.push({
        id: String(comment.id),
        // Made from the item, never taken from the answer.
        url: `${item.url}#issuecomment-${comment.id}`,
        // Nobody named, as for a deleted account: no author (0008).
        ...(author === undefined ? {} : { author: yield* trust.actor(repo, author) }),
        body: fitText(comment.body),
        createdAt: Date.parse(comment.created_at)
      })
    }
    return found
  })

  /** The combined state of a commit's statuses. Who set them is not said (0010). */
  const checks = Effect.fnUntraced(function* (item: ForgeItemRef, sha: string) {
    const statuses = yield* requests.getAll(
      `/repos/${repoPath(item.forge.repo)}/commits/${sha}/status?limit=${perPage}`,
      Status,
      (page) => page.statuses ?? [],
      `the statuses of ${item.url}`,
      (page) => page.total_count
    )
    const state = combineChecks(statuses.map(({ status }) => statusState(status)))
    return state === undefined ? undefined : { state }
  })

  /** Who last closed the item, from its whole timeline. */
  const closerOf = Effect.fnUntraced(function* (item: ForgeItemRef, number: number) {
    const events = yield* requests.getAll(
      `/repos/${repoPath(item.forge.repo)}/issues/${number}/timeline?limit=${perPage}`,
      Schema.Array(TimelineEvent),
      (page) => page,
      `the timeline of ${item.url}`
    )
    let closer: ForgeIdentity | undefined
    for (const event of events) if (event.type === "close") closer = named(event.user)
    return closer
  })

  const readItem = Effect.fn("Gitea.readItem")(function* (item: ForgeItemRef) {
    const { repo } = item.forge
    if (item.kind === "commit" && item.forge.sha !== undefined) {
      const commit = yield* requests.getJson(
        `/repos/${repoPath(repo)}/git/commits/${item.forge.sha}`,
        Commit,
        `commit ${item.forge.sha} of ${repo}`,
        item.url
      )
      const commitChecks = yield* checks(item, commit.sha)
      return {
        address: item.url,
        title: firstLine(commit.commit.message),
        head: { sha: commit.sha },
        ...(commitChecks === undefined ? {} : { checks: commitChecks }),
        // A Gitea has no comments on a commit.
        comments: []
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
      `/repos/${repoPath(repo)}/issues/${number}`,
      Issue,
      `${repo}#${number}`,
      item.url
    )
    const said = yield* comments(item, number)
    const pull =
      item.kind === "pull-request"
        ? yield* requests.getJson(
            `/repos/${repoPath(repo)}/pulls/${number}`,
            Pull,
            `pull request ${repo}#${number}`,
            item.url
          )
        : undefined
    const merged = pull?.merged === true
    const closer = issue.state === "closed" && !merged ? yield* closerOf(item, number) : undefined
    const mergedBy = named(pull?.merged_by)
    const state: NonNullable<ItemReading["state"]> = merged
      ? {
          value: "merged",
          ...(mergedBy === undefined ? {} : { by: yield* trust.actor(repo, mergedBy) })
        }
      : issue.state === "closed"
        ? {
            value: "closed",
            ...(closer === undefined ? {} : { by: yield* trust.actor(repo, closer) })
          }
        : { value: "open" }
    if (pull === undefined) {
      return {
        address: item.url,
        title: fitText(issue.title, 1000),
        state,
        comments: said
      } satisfies ItemReading
    }
    const headChecks = yield* checks(item, pull.head.sha)
    return {
      address: item.url,
      title: fitText(pull.title, 1000),
      state,
      // Who pushed is not said (0010).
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
