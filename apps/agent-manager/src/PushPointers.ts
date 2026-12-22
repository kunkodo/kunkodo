import { forgeItemRefOf, githubHost, integrationKeyOfHost } from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { isIP } from "node:net"
import { resolve } from "node:path"
import type { Git } from "./Git.ts"
import type { ForgeRepository, PointerAction, PushObservation } from "./PointerActions.ts"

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
    4_000_000
  )
  if (dropped > 0) {
    yield* Effect.logWarning("Remote-tracking refs exceeded the capture limit")
    return null
  }
  return Object.fromEntries(
    output.split("\n").flatMap((line) => {
      const [sha, ref, symref] = line.split(" ")
      return sha !== undefined && shaPattern.test(sha) && ref && symref === "" ? [[ref, sha]] : []
    })
  )
})

const repositoryAt = (
  remote: string
): (ForgeRepository & { readonly scheme: string }) | undefined => {
  const scp = remote.includes("://") ? null : /^(?:[^@/:]+@)?([\w.-]+):([\w./-]+)$/.exec(remote)
  const url = scp === null ? remote : `ssh://${scp[1]}/${scp[2]}`
  if (!URL.canParse(url)) return
  const parsed = new URL(url)
  if (!["http:", "https:", "ssh:"].includes(parsed.protocol)) return
  const ssh = parsed.protocol === "ssh:"
  const hostname = parsed.hostname.replace(/\.$/, "").replace(/^\[|\]$/g, "")
  if (ssh && (!hostname.includes(".") || isIP(hostname) !== 0)) return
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
  return { scheme: ssh ? "https:" : parsed.protocol, host: integration.host, repo }
}

export function pushedCommit(remote: string, sha: string) {
  const repository = shaPattern.test(sha) ? repositoryAt(remote) : undefined
  if (repository === undefined) return
  const { scheme, host, repo } = repository
  return forgeItemRefOf(`${scheme}//${host}/${repo}/commit/${sha}`)
}

const remoteNames = (git: Git["Service"], folder: string) =>
  git
    .run(folder, ["remote"])
    .pipe(Effect.map((names) => names.split("\n").filter((name) => name !== "")))

export const checkoutRepository = Effect.fn("PushPointers.checkoutRepository")(function* (
  git: Git["Service"],
  folder: string
) {
  const names = yield* remoteNames(git, folder)
  const name = names.includes("origin") ? "origin" : names.length === 1 ? names[0] : undefined
  if (name === undefined) return
  return repositoryAt((yield* git.run(folder, ["remote", "get-url", "--", name])).trim())
})

const maxExaminedRefs = 50

export const confirmPushes = Effect.fn("PushPointers.confirmPushes")(function* (
  git: Git["Service"],
  folder: string,
  before: RemoteRefs,
  after: RemoteRefs,
  pushes: readonly PushObservation[],
  checkoutHead: string | null
) {
  const changed = Object.entries(after).filter(
    ([ref, sha]) => !Object.hasOwn(before, ref) || before[ref] !== sha
  )
  // A renamed remote can move the name without moving the commit.
  const removed = new Map<string, string[]>()
  for (const [ref, sha] of Object.entries(before)) {
    if (Object.hasOwn(after, ref)) continue
    const previous = removed.get(sha)
    if (previous === undefined) removed.set(sha, [ref])
    else previous.push(ref)
  }
  const confirmed = new Map<PushObservation, PointerAction[]>()
  if (changed.length === 0 || pushes.length === 0) return confirmed

  const readCommonDir = (path: string) =>
    git
      .run(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      .pipe(Effect.map((result) => result.trim()))
  const remotes = (yield* remoteNames(git, folder)).toSorted((a, b) => b.length - a.length)
  const inRepo = new Map<PushObservation, string>()
  for (const push of pushes) {
    const cwd = push.directories.reduce((path, dir) => resolve(path, dir), push.cwd ?? folder)
    if (cwd === folder) {
      if (checkoutHead !== null && checkoutHead !== "") inRepo.set(push, checkoutHead)
      continue
    }
    // A literal -C can name another worktree of this repository. An
    // implicit Codex cwd must still be within the session's checkout.
    if (push.directories.length === 0) {
      const top = yield* git.run(cwd, ["rev-parse", "--show-toplevel"]).pipe(
        Effect.map((line) => line.trim()),
        Effect.orElseSucceed(() => "")
      )
      if (top === folder && checkoutHead !== null && checkoutHead !== "")
        inRepo.set(push, checkoutHead)
      continue
    }
    const sameRepo = yield* readCommonDir(cwd).pipe(
      Effect.flatMap((other) => readCommonDir(folder).pipe(Effect.map((own) => own === other))),
      Effect.orElseSucceed(() => false)
    )
    if (!sameRepo) continue
    const sha = yield* git.run(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(
      Effect.map((line) => line.trim()),
      Effect.orElseSucceed(() => "")
    )
    if (sha !== null && sha !== "") inRepo.set(push, sha)
  }

  const localHistory = new Map<string, Set<string>>()
  const candidates = [...inRepo.keys()]
  const recentRefs: Array<{
    ref: string
    sha: string
    remote: string
    push: PushObservation
    head: string
  }> = []
  const headRefs: typeof recentRefs = []
  const otherRefs: typeof recentRefs = []
  for (const [ref, sha] of changed) {
    const remote = remotes.find((name) => ref.startsWith(name + "/"))
    if (remote === undefined) continue
    if (
      !Object.hasOwn(before, ref) &&
      removed.get(sha)?.some((old) => old.endsWith(ref.slice(remote.length)))
    )
      continue
    const push =
      candidates.findLast((candidate) => candidate.remote === remote) ??
      candidates.findLast((candidate) => candidate.remote === undefined)
    if (push === undefined) continue
    const head = inRepo.get(push)
    if (head === undefined) continue

    let recent = localHistory.get(head)
    if (recent === undefined) {
      const commits = yield* git.run(folder, ["rev-list", "--max-count=256", head])
      recent = new Set(commits.trim().split("\n"))
      localHistory.set(head, recent)
    }
    const queue = sha === head ? headRefs : recent.has(sha) ? recentRefs : otherRefs
    queue.push({ ref, sha, remote, push, head })
  }

  const remoteUrls = new Map<string, string | undefined>()
  const olderReach = new Map<string, boolean>()
  const linked = new Set<string>()
  let examined = 0
  // A flood of secondary refs must not spend the process budget before a
  // ref whose commit is already known to be in the pushing HEAD's history.
  for (const { ref, sha, remote, push, head } of [...headRefs, ...recentRefs, ...otherRefs]) {
    const key = head + ":" + sha
    const reachable = localHistory.get(head)?.has(sha) || olderReach.get(key)
    if (reachable === false) continue
    if (!remoteUrls.has(remote)) {
      const urls = (yield* git.run(folder, ["remote", "get-url", "--push", "--all", "--", remote]))
        .trim()
        .split("\n")
      remoteUrls.set(remote, urls.length === 1 ? urls[0] : undefined)
    }
    const url = remoteUrls.get(remote)
    const item = url === undefined ? undefined : pushedCommit(url, sha)
    if (item === undefined || linked.has(item.url)) continue
    if (++examined > maxExaminedRefs) {
      yield* Effect.logWarning(
        `Push recognition examined at most ${maxExaminedRefs} changed tracking refs`
      )
      break
    }

    if (!reachable) {
      const contains = yield* git.run(folder, ["merge-base", "--is-ancestor", sha, head]).pipe(
        Effect.as(true),
        Effect.catchTag("GitCommandFailed", (error) =>
          error.exitCode === 1 ? Effect.succeed(false) : Effect.fail(error)
        )
      )
      olderReach.set(key, contains)
      if (!contains) continue
    }

    // A reachability check alone cannot distinguish a fetch of a commit
    // the engineer already has. An available reflog can rule that out.
    const reflog = yield* git
      .run(folder, ["reflog", "show", "-1", "--format=%gs", `refs/remotes/${ref}`])
      .pipe(Effect.orElseSucceed(() => ""))
    if (/^(?:fetch|pull)(?:[ :]|$)/.test(reflog)) continue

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
