import { CommitSha, type ForgeItemRef, type KnownForgeCheckState } from "@kunkodo/protocol"
import { Effect, type Redacted, Schema } from "effect"
import type { HttpClient } from "effect/http"
import { type ForgeApi, ForgeRequestFailed, makeForgeRequests } from "./ForgeHttp.ts"
import type { ForgeAccess, ForgeConnection, ForgeIdentity, ItemReading } from "./ForgeProvider.ts"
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

// A Gitea's API, at `/api/v1` of its host, read for the items there
// (events-integrations 0004, 0005, 0010). Forgejo has the same API. The token
// needs `read:user` (for "who am I"), `read:repository` and `read:issue`.

const api = (host: string, token: Redacted.Redacted<string>): ForgeApi => ({
  base: `https://${host}/api/v1`,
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
  token: Redacted.Redacted<string>
) => makeForgeRequests(http, api(host, token)).getJson("/user", ForgeAccount, "the token's user")

export const connectGitea = (http: HttpClient.HttpClient, access: ForgeAccess): ForgeConnection => {
  const requests = makeForgeRequests(http, api(access.key.host, access.token))
  const trust = makeTrust({
    engineerId: access.userId,
    collaborates: (repo, login) =>
      requests.exists(
        `/repos/${repoPath(repo)}/collaborators/${encodeURIComponent(login)}`,
        `whether ${login} collaborates on ${repo}`
      )
  })

  /** The comments: Gitea answers them all at once. */
  const comments = Effect.fnUntraced(function* (repo: string, number: number, itemUrl: string) {
    const answer = yield* requests.getJson(
      `/repos/${repoPath(repo)}/issues/${number}/comments`,
      Schema.Array(Comment),
      `the comments on ${repo}#${number}`
    )
    const found: Array<ForgeComment> = []
    for (const comment of answer) {
      const author = named(comment.user)
      found.push({
        id: String(comment.id),
        // Made from the item, never taken from the answer.
        url: `${itemUrl}#issuecomment-${comment.id}`,
        author:
          author === undefined
            ? { login: "Ghost", trust: "unvouched" }
            : yield* trust.actor(repo, author),
        body: fitText(comment.body),
        createdAt: Date.parse(comment.created_at)
      })
    }
    return found
  })

  const checks = Effect.fnUntraced(function* (repo: string, sha: string) {
    const statuses = yield* requests.getAll(
      `/repos/${repoPath(repo)}/commits/${sha}/status?limit=${perPage}`,
      Status,
      (page) => page.statuses ?? [],
      `the statuses of ${sha}`,
      perPage,
      (page) => page.total_count
    )
    const combined = combineChecks(
      statuses.map(({ status, creator }) => {
        const by = named(creator)?.login
        return { state: statusState(status), ...(by === undefined ? {} : { by }) }
      })
    )
    if (combined === undefined) return undefined
    return {
      state: combined.state,
      ...(combined.by === undefined ? {} : { by: yield* trust.actor(repo, { login: combined.by }) })
    }
  })

  /**
   * The item's timeline, whole: who last closed it, and who last pushed to a
   * pull request (`pull_push`, recorded by Gitea for the account that pushed).
   */
  const timeline = Effect.fnUntraced(function* (repo: string, number: number) {
    const events = yield* requests.getAll(
      `/repos/${repoPath(repo)}/issues/${number}/timeline?limit=${perPage}`,
      Schema.Array(TimelineEvent),
      (page) => page,
      `the timeline of ${repo}#${number}`,
      perPage
    )
    let closer: ForgeIdentity | undefined
    let pusher: ForgeIdentity | undefined
    for (const event of events) {
      const who = named(event.user)
      if (event.type === "close") closer = who
      if (event.type === "pull_push") pusher = who
    }
    return { closer, pusher }
  })

  const readItem = Effect.fn("Gitea.readItem")(function* (item: ForgeItemRef) {
    const { repo } = item.forge
    if (item.kind === "commit" && item.forge.sha !== undefined) {
      const commit = yield* requests.getJson(
        `/repos/${repoPath(repo)}/git/commits/${item.forge.sha}`,
        Commit,
        `commit ${item.forge.sha} of ${repo}`
      )
      const commitChecks = yield* checks(repo, commit.sha)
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
      `${repo}#${number}`
    )
    const said = yield* comments(repo, number, item.url)
    const pull =
      item.kind === "pull-request"
        ? yield* requests.getJson(
            `/repos/${repoPath(repo)}/pulls/${number}`,
            Pull,
            `pull request ${repo}#${number}`
          )
        : undefined
    const merged = pull?.merged === true
    const needsTimeline = pull !== undefined || (issue.state === "closed" && !merged)
    const events: {
      readonly closer?: ForgeIdentity | undefined
      readonly pusher?: ForgeIdentity | undefined
    } = needsTimeline ? yield* timeline(repo, number) : {}
    const author = named(issue.user)
    const closer = events.closer
    const closedBy =
      issue.state === "closed" && !merged && closer !== undefined
        ? yield* trust.actor(
            repo,
            closer,
            // Closing another's item needs a collaborator's access.
            author !== undefined &&
              (closer.id !== undefined && author.id !== undefined
                ? closer.id === author.id
                : closer.login.toLowerCase() === author.login.toLowerCase())
              ? {}
              : { implied: true }
          )
        : undefined
    const mergedBy = named(pull?.merged_by)
    const state: NonNullable<ItemReading["state"]> = merged
      ? {
          value: "merged",
          // Merging needs a collaborator's access.
          ...(mergedBy === undefined
            ? {}
            : { by: yield* trust.actor(repo, mergedBy, { implied: true }) })
        }
      : issue.state === "closed"
        ? { value: "closed", ...(closedBy === undefined ? {} : { by: closedBy }) }
        : { value: "open" }
    if (pull === undefined) {
      return {
        address: item.url,
        title: fitText(issue.title, 1000),
        state,
        comments: said
      } satisfies ItemReading
    }
    const headChecks = yield* checks(repo, pull.head.sha)
    const pusher = events.pusher
    return {
      address: item.url,
      title: fitText(pull.title, 1000),
      state,
      head: {
        sha: pull.head.sha,
        ...(pusher === undefined ? {} : { by: yield* trust.actor(repo, pusher) })
      },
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
