import { forgeItemRefOf, githubHost, integrationKeyOfHost } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { resolve } from "node:path"
import type { Git } from "./Git.ts"
import type { PointerAction, PushObservation } from "./PointerActions.ts"

const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const RemoteRefs = Schema.Record(
  Schema.String,
  Schema.String.check(Schema.isPattern(shaPattern))
)
export type RemoteRefs = typeof RemoteRefs.Type

export const readRemoteRefs = Effect.fn("PushPointers.readRemoteRefs")(function* (
  git: Git["Service"],
  folder: string
) {
  const { output, dropped } = yield* git.runLimited(
    folder,
    ["for-each-ref", "--format=%(objectname) %(refname:strip=2) %(symref)", "refs/remotes/"],
    1_000_000
  )
  if (dropped > 0) return null
  return Object.fromEntries(
    output.split("\n").flatMap((line) => {
      const [sha, ref, symref] = line.split(" ")
      return sha !== undefined && shaPattern.test(sha) && ref && symref === "" ? [[ref, sha]] : []
    })
  )
})

export function pushedCommit(remote: string, sha: string) {
  if (!shaPattern.test(sha)) return
  const scp = remote.includes("://") ? null : /^(?:[^@/:]+@)?([\w.-]+):([\w./-]+)$/.exec(remote)
  const url = scp === null ? remote : `ssh://${scp[1]}/${scp[2]}`
  if (!URL.canParse(url)) return
  const parsed = new URL(url)
  if (!["http:", "https:", "ssh:"].includes(parsed.protocol)) return
  const ssh = parsed.protocol === "ssh:"
  const authority = ssh ? parsed.hostname : parsed.host
  const integration = integrationKeyOfHost(
    ssh && authority === "ssh.github.com" ? githubHost : authority
  )
  if (
    integration === undefined ||
    /(?:^|\.)(?:gitlab\.com|bitbucket\.org)$/.test(parsed.hostname.toLowerCase().replace(/\.$/, ""))
  )
    return
  const repo = parsed.pathname
    .slice(1)
    .replace(/\/$/, "")
    .replace(/\.git$/, "")
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return
  return forgeItemRefOf(
    `${ssh ? "https:" : parsed.protocol}//${integration.host}/${repo}/commit/${sha}`
  )
}

export const confirmPushes = Effect.fn("PushPointers.confirmPushes")(function* (
  git: Git["Service"],
  folder: string,
  before: RemoteRefs,
  after: RemoteRefs,
  pushes: readonly PushObservation[],
  head: string | null
) {
  const changed = Object.entries(after).filter(
    ([ref, sha]) => !Object.hasOwn(before, ref) || before[ref] !== sha
  )
  const confirmed = new Map<PushObservation, PointerAction[]>()
  if (changed.length === 0 || pushes.length === 0) return confirmed

  const readCommonDir = (path: string) =>
    git
      .run(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      .pipe(Effect.map((result) => result.trim()))
  const remotes = (yield* git.run(folder, ["remote"]))
    .trim()
    .split("\n")
    .filter((remote) => remote !== "")
    .toSorted((a, b) => b.length - a.length)
  const inRepo: PushObservation[] = []
  for (const push of pushes) {
    const cwd = push.directories.reduce((path, dir) => resolve(path, dir), folder)
    if (
      cwd === folder ||
      (yield* readCommonDir(cwd).pipe(
        Effect.flatMap((other) => readCommonDir(folder).pipe(Effect.map((own) => own === other))),
        // A literal -C or cd can name a checkout that no longer exists.
        Effect.orElseSucceed(() => false)
      ))
    )
      inRepo.push(push)
  }

  const localReach = new Map<string, boolean>()
  const remoteUrls = new Map<string, string | undefined>()
  const linked = new Set<string>()
  for (const [ref, sha] of changed) {
    const remote = remotes.find((name) => ref.startsWith(name + "/"))
    if (remote === undefined) continue
    const push =
      inRepo.findLast((candidate) => candidate.remote === remote) ??
      inRepo.findLast((candidate) => candidate.remote === undefined)
    if (push === undefined) continue

    if (!remoteUrls.has(remote)) {
      const urls = (yield* git.run(folder, ["remote", "get-url", "--push", "--all", "--", remote]))
        .trim()
        .split("\n")
      remoteUrls.set(remote, urls.length === 1 ? urls[0] : undefined)
    }
    const url = remoteUrls.get(remote)
    const item = url === undefined ? undefined : pushedCommit(url, sha)
    if (item === undefined || linked.has(item.url)) continue

    // A reachability check alone cannot distinguish a fetch of a commit
    // the engineer already has. An available reflog can rule that out.
    const reflog = yield* git
      .run(folder, ["reflog", "show", "-1", "--format=%gs", `refs/remotes/${ref}`])
      .pipe(Effect.orElseSucceed(() => ""))
    if (/^(?:fetch|pull)(?:[ :]|$)/.test(reflog)) continue

    if (!localReach.has(sha)) {
      const branches = yield* git.run(folder, [
        "for-each-ref",
        "--count=1",
        `--contains=${sha}`,
        "refs/heads/"
      ])
      const fromHead =
        branches === "" &&
        head !== null &&
        head !== "" &&
        (yield* git.run(folder, ["merge-base", "--is-ancestor", sha, head]).pipe(
          Effect.as(true),
          Effect.catchTag("GitCommandFailed", (error) =>
            error.exitCode === 1 ? Effect.succeed(false) : Effect.fail(error)
          )
        ))
      localReach.set(sha, branches !== "" || fromHead)
    }
    if (!localReach.get(sha)) continue
    linked.add(item.url)
    const action: PointerAction = {
      toolCallId: push.toolCallId,
      action: "pushed",
      link: { kind: item.kind, target: item.url, forge: item.forge }
    }
    const existing = confirmed.get(push)
    if (existing === undefined) confirmed.set(push, [action])
    else existing.push(action)
  }
  return confirmed
})
