import { ToolCallId } from "@kunkodo/protocol"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect, test } from "vitest"
import { Git } from "./Git.ts"
import { confirmPushes, pushedCommit, readRemoteRefs } from "./PushPointers.ts"
import { commitFile, seedRepository, tempFolder, testGit } from "./test/TestGit.ts"

const sha = "a".repeat(40)

test.each([
  ["git@github.com:team/repo.git", "https://github.com/team/repo"],
  ["ssh://git@ssh.github.com:443/team/repo.git", "https://github.com/team/repo"],
  ["ssh://git@gitea.example:2222/team/repo.git", "https://gitea.example/team/repo"],
  ["https://user:password@gitea.example:443/team/repo.git", "https://gitea.example/team/repo"],
  ["https://gitlab.com/team/repo.git", undefined],
  ["git@bitbucket.org:team/repo.git", undefined],
  ["git@github-work:team/repo.git", undefined],
  ["git@10.0.0.5:team/repo.git", undefined],
  ["ssh://git@[::1]:2222/team/repo.git", undefined],
  ["/tmp/team/repo.git", undefined]
])("uses the forge address of %s", (remote, target) => {
  expect(pushedCommit(remote, sha)?.url).toBe(
    target === undefined ? undefined : `${target}/commit/${sha}`
  )
})

it.effect("confirms silent pushes and ignores unchanged, symbolic and fetch-only refs", () =>
  Effect.gen(function* () {
    const git = yield* Git
    const repo = yield* seedRepository
    const bare = yield* tempFolder
    const source = yield* seedRepository
    const fetched = yield* commitFile(source, "elsewhere", "not a local commit")
    yield* git.run(bare, ["init", "--bare"])
    yield* git.run(repo, ["remote", "add", "origin", "git@ssh.github.com:team/repo.git"])
    const push = (ref: string) =>
      git.run(repo, ["-c", `remote.origin.pushurl=${bare}`, "push", "-q", "origin", ref])
    yield* push("HEAD:refs/heads/main")
    const before = yield* readRemoteRefs(git, repo)
    assert(before !== null)
    const old = before["origin/main"]
    assert(old !== undefined)
    yield* git.run(bare, ["update-ref", "refs/heads/base", old])
    const head = yield* commitFile(repo, "new.txt", "new")
    yield* push("HEAD:refs/heads/main")
    yield* push("HEAD:refs/heads/second")
    yield* git.run(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
    yield* git.run(repo, ["fetch", source, "+HEAD:refs/remotes/origin/external"])
    yield* git.run(repo, ["fetch", bare, "+refs/heads/base:refs/remotes/origin/fetched-local"])
    const after = yield* readRemoteRefs(git, repo)
    assert(after !== null)
    assert.deepStrictEqual(after, {
      "origin/main": head,
      "origin/second": head,
      "origin/external": fetched,
      "origin/fetched-local": old
    })
    const observation = {
      toolCallId: ToolCallId.make("push"),
      directories: [repo],
      remote: "origin"
    }
    const confirmed = yield* confirmPushes(git, repo, before, after, [observation], head)
    assert.deepStrictEqual(
      confirmed.get(observation)?.map(({ link }) => link.target),
      [`https://github.com/team/repo/commit/${head}`]
    )
    assert.strictEqual((yield* confirmPushes(git, repo, after, after, [observation], head)).size, 0)
    assert.strictEqual((yield* confirmPushes(git, repo, before, after, [], head)).size, 0)
  }).pipe(Effect.provide(testGit()))
)

it.effect("checks the pushing HEAD before spending the budget on 60 fetched refs", () =>
  Effect.gen(function* () {
    const git = yield* Git
    const repo = yield* seedRepository
    const peer = yield* seedRepository
    const bare = yield* tempFolder
    yield* git.run(bare, ["init", "--bare"])
    yield* git.run(repo, ["remote", "add", "origin", "git@github.com:team/repo.git"])
    const before = yield* readRemoteRefs(git, repo)
    assert(before !== null)
    for (let branch = 100; branch < 160; branch++)
      yield* git.run(peer, ["branch", `dependabot/${branch}`])
    yield* git.run(repo, [
      "fetch",
      peer,
      "+refs/heads/dependabot/*:refs/remotes/origin/dependabot/*"
    ])
    const head = yield* commitFile(repo, "work.txt")
    yield* git.run(repo, [
      "-c",
      `remote.origin.pushurl=${bare}`,
      "push",
      "-q",
      "-u",
      "origin",
      "HEAD:work"
    ])
    const after = yield* readRemoteRefs(git, repo)
    assert(after !== null)
    assert.lengthOf(Object.keys(after), 61)
    const push = { toolCallId: ToolCallId.make("push"), directories: [], remote: "origin" }
    const confirmed = yield* confirmPushes(git, repo, before, after, [push], head)
    assert.deepStrictEqual(
      confirmed.get(push)?.map(({ link }) => link.target),
      [`https://github.com/team/repo/commit/${head}`]
    )
  }).pipe(Effect.provide(testGit()))
)
