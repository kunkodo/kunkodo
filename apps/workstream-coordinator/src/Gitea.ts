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

// A Gitea's API, at `/api/v1` of its host, read for the items there
// (events-integrations 0004, 0005). Forgejo has the same API.

const api = (host: string, token: Redacted.Redacted<string>): ForgeApi => ({
  base: `https://${host}/api/v1`,
  name: host,
  token,
  scheme: "token",
  headers: { accept: "application/json" }
})

const User = Schema.NullOr(ForgeUser)

const Issue = Schema.Struct({
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  user: User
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
  author: Schema.optionalKey(User)
})

const Comment = Schema.Struct({
  id: CommentNumber,
  user: User,
  body: Schema.String,
  created_at: ForgeTime
})

const Status = Schema.Struct({
  statuses: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        status: Schema.Literals(["pending", "success", "error", "failure", "warning"]),
        creator: Schema.optionalKey(User)
      })
    )
  )
})

const TimelineEvent = Schema.Struct({ type: Schema.String, user: User })

const pageSize = 50
const maxPages = 10

/** The login a Gitea answers `GET /api/v1/user` with. */
export const giteaWhoAmI = (
  http: HttpClient.HttpClient,
  host: string,
  token: Redacted.Redacted<string>
) =>
  makeForgeRequests(http, api(host, token))
    .getJson("/user", ForgeUser, "the token's user")
    .pipe(Effect.map(({ value }) => value.login))

export const connectGitea = (http: HttpClient.HttpClient, access: ForgeAccess): ForgeConnection => {
  const requests = makeForgeRequests(http, api(access.key.host, access.token))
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
    how?: { readonly implied?: boolean }
  ) {
    return { login, trust: yield* trust.trustOf(repo, login, how) } satisfies ForgeActor
  })

  const comments = Effect.fnUntraced(function* (repo: string, number: number, itemUrl: string) {
    const answer = yield* requests.getJson(
      `/repos/${repoPath(repo)}/issues/${number}/comments`,
      Schema.Array(Comment),
      `the comments on ${repo}#${number}`
    )
    const found: Array<ForgeComment> = []
    for (const comment of answer.value) {
      found.push({
        id: String(comment.id),
        // Made from the item, never taken from the answer.
        url: `${itemUrl}#issuecomment-${comment.id}`,
        author:
          comment.user === null
            ? { login: "Ghost", trust: "unvouched" }
            : yield* actor(repo, comment.user.login),
        body: fitText(comment.body),
        createdAt: Date.parse(comment.created_at)
      })
    }
    return { comments: found, fresh: answer.fresh }
  })

  const checks = Effect.fnUntraced(function* (repo: string, sha: string) {
    const answer = yield* requests.getJson(
      `/repos/${repoPath(repo)}/commits/${sha}/status`,
      Status,
      `the statuses of ${sha}`
    )
    const combined = combineChecks(
      (answer.value.statuses ?? []).map(({ status, creator }) => ({
        // A warning does not fail a commit on Gitea.
        state: (status === "warning" ? "success" : status) satisfies KnownForgeCheckState,
        ...(creator === undefined || creator === null ? {} : { by: creator.login })
      }))
    )
    if (combined === undefined) return { fresh: answer.fresh }
    return {
      fresh: answer.fresh,
      checks: {
        state: combined.state,
        ...(combined.by === undefined ? {} : { by: yield* actor(repo, combined.by) })
      }
    }
  })

  const commit = Effect.fnUntraced(function* (repo: string, sha: string) {
    const found = yield* requests.getJson(
      `/repos/${repoPath(repo)}/git/commits/${sha}`,
      Commit,
      `commit ${sha} of ${repo}`
    )
    const login = found.value.author?.login
    return {
      fresh: found.fresh,
      sha: found.value.sha,
      title: firstLine(found.value.commit.message),
      ...(login === undefined ? {} : { by: yield* actor(repo, login) })
    }
  })

  /**
   * Who last closed the issue or pull request, from its timeline: its author
   * as Gitea vouches for them; anyone else needs a collaborator's access.
   */
  const closer = Effect.fnUntraced(function* (
    repo: string,
    number: number,
    author: string | undefined
  ) {
    let last: string | undefined
    let fresh = false
    for (let page = 1; page <= maxPages; page++) {
      const answer = yield* requests.getJson(
        `/repos/${repoPath(repo)}/issues/${number}/timeline?limit=${pageSize}&page=${page}`,
        Schema.Array(TimelineEvent),
        `the timeline of ${repo}#${number}`
      )
      fresh ||= answer.fresh
      for (const event of answer.value) {
        if (event.type === "close" && event.user !== null) last = event.user.login
      }
      if (answer.value.length < pageSize) break
    }
    if (last === undefined) return { fresh }
    const own = last.toLowerCase() === author?.toLowerCase()
    return { fresh, by: yield* actor(repo, last, own ? {} : { implied: true }) }
  })

  const readItem = Effect.fn("Gitea.readItem")(function* (item: ForgeItemRef) {
    const { repo } = item.forge
    if (item.kind === "commit" && item.forge.sha !== undefined) {
      const found = yield* commit(repo, item.forge.sha)
      const found_checks = yield* checks(repo, found.sha)
      const reading: ItemReading = {
        address: item.url,
        title: found.title,
        head: { sha: found.sha, ...(found.by === undefined ? {} : { by: found.by }) },
        ...(found_checks.checks === undefined ? {} : { checks: found_checks.checks }),
        // A Gitea has no comments on a commit.
        comments: []
      }
      return { reading, fresh: found.fresh || found_checks.fresh }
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
    const merged = pull?.value.merged === true
    const closed =
      issue.value.state === "closed" && !merged
        ? yield* closer(repo, number, issue.value.user?.login)
        : { fresh: false, by: undefined }
    const mergedBy = pull?.value.merged_by?.login
    const state: NonNullable<ItemReading["state"]> = merged
      ? {
          value: "merged",
          // Merging needs a collaborator's access.
          ...(mergedBy === undefined ? {} : { by: yield* actor(repo, mergedBy, { implied: true }) })
        }
      : issue.value.state === "closed"
        ? { value: "closed", ...(closed.by === undefined ? {} : { by: closed.by }) }
        : { value: "open" }
    if (pull === undefined) {
      const reading: ItemReading = {
        address: item.url,
        title: fitText(issue.value.title, 1000),
        state,
        comments: said.comments
      }
      return { reading, fresh: issue.fresh || said.fresh || closed.fresh }
    }
    const head = yield* commit(repo, pull.value.head.sha)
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
      fresh:
        issue.fresh || said.fresh || closed.fresh || pull.fresh || head.fresh || headChecks.fresh
    }
  })

  return {
    readItem,
    startRound: trust.startRound,
    meter: Effect.sync(requests.meter)
  }
}
