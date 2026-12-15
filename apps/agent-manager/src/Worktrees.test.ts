import { assert, layer } from "@effect/vitest"
import { NotGitRepository, SessionId, WorktreeHasUncommittedChanges } from "@kunkodo/protocol"
import { Effect, Fiber, FileSystem, Path } from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { Git, GitCommandFailed } from "./Git.ts"
import {
  commitFile,
  emptyRepository,
  installHook,
  seedRepository,
  tempFolder,
  testGit,
  waitForFile,
  writeFile
} from "./TestGit.ts"
import { errorFields, interleaved } from "./TestStores.ts"
import {
  RepositoryHasNoCommits,
  type WorktreeCheckout,
  WorktreeAlreadyExists,
  WorktreeFolderError,
  WorktreeHasDetachedCommits,
  WorktreeHasSubmodules,
  WorktreeNotLinked,
  Worktrees
} from "./Worktrees.ts"

/** For tests that run a great many git commands, on a busy machine. */
const slow = 30_000

let count = 0
/** A new session id. Only its form matters here. */
const nextSessionId = () =>
  SessionId.make(`01a2774f-138b-7000-8000-${String(++count).padStart(12, "0")}`)

/** Where the service puts a session's worktree. */
const expectedCheckout = Effect.fn("expectedCheckout")(function* (sessionId: SessionId) {
  const config = yield* AgentManagerConfig
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(config.dataDir, { recursive: true })
  const checkout: WorktreeCheckout = {
    type: "worktree",
    path: path.join(yield* fs.realPath(config.dataDir), "worktrees", sessionId),
    branch: `kunkodo/${sessionId}`,
    removed: false
  }
  return checkout
})

/** Creates a session's worktree. */
const createWorktree = Effect.fn("createWorktree")(function* (projectPath: string) {
  const worktrees = yield* Worktrees
  const sessionId = nextSessionId()
  const created = yield* worktrees.create({ sessionId, projectPath })
  const checkout = yield* expectedCheckout(sessionId)
  assert.deepStrictEqual(created.checkout, checkout)
  return { ...created, sessionId, projectPath, checkout }
})

const head = Effect.fn("head")(function* (directory: string, ref: string = "HEAD") {
  const git = yield* Git
  return (yield* git.run(directory, ["rev-parse", ref])).trim()
})

const branches = Effect.fn("branches")(function* (repository: string) {
  const git = yield* Git
  const output = yield* git.run(repository, ["for-each-ref", "--format=%(refname:short)"])
  return output.split("\n").filter((name) => name !== "")
})

const worktreePaths = Effect.fn("worktreePaths")(function* (repository: string) {
  const git = yield* Git
  const output = yield* git.run(repository, ["worktree", "list", "--porcelain"])
  return [...output.matchAll(/^worktree (.*)$/gm)].map((match) => match[1])
})

/** Fails unless the repository is as it was before any session, with no folder left. */
const assertNothingLeft = Effect.fn("assertNothingLeft")(function* (
  repository: string,
  sessionId: SessionId
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { path: folder } = yield* expectedCheckout(sessionId)
  assert.deepStrictEqual(yield* branches(repository), ["main"])
  assert.deepStrictEqual(yield* worktreePaths(repository), [repository])
  assert.strictEqual(yield* fs.exists(folder), false)
  const internal = path.join(repository, ".git/worktrees", sessionId)
  assert.strictEqual(yield* fs.exists(internal), false)
})

layer(testGit())("Worktrees.create", (it) => {
  it.effect("checks out the project's commit on the session's own branch", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const fs = yield* FileSystem.FileSystem
      const repository = yield* seedRepository
      // Neither an uncommitted change nor the project's branch comes along.
      yield* git.run(repository, ["checkout", "--quiet", "-b", "feature"])
      const commit = yield* commitFile(repository, "feature.md")
      yield* writeFile(repository, "README.md", "changed")
      yield* git.run(repository, ["config", "branch.autoSetupMerge", "always"])

      const { checkout, hookFailure } = yield* createWorktree(repository)

      assert.strictEqual(hookFailure, undefined)
      assert.strictEqual(yield* head(checkout.path), commit)
      assert.strictEqual(
        yield* git.run(checkout.path, ["symbolic-ref", "HEAD"]),
        `refs/heads/${checkout.branch}\n`
      )
      assert.strictEqual(yield* fs.readFileString(`${checkout.path}/README.md`), "README.md")
      assert.strictEqual(yield* git.run(checkout.path, ["status", "--porcelain"]), "")
      assert.strictEqual(
        yield* git.run(repository, [
          "for-each-ref",
          "--format=%(upstream)",
          `refs/heads/${checkout.branch}`
        ]),
        "\n"
      )
      assert.strictEqual(yield* fs.readFileString(`${repository}/README.md`), "changed")
    })
  )

  it.effect("starts from the commit of a detached HEAD", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const repository = yield* seedRepository
      yield* git.run(repository, ["checkout", "--quiet", "--detach"])
      const commit = yield* commitFile(repository, "detached.md")
      const { checkout, discard } = yield* createWorktree(repository)
      assert.strictEqual(yield* head(checkout.path), commit)
      // Nothing but the session's branch has the commit, so that stays.
      yield* discard
      assert.deepStrictEqual(yield* worktreePaths(repository), [repository])
      assert.strictEqual(yield* head(repository, checkout.branch), commit)
    })
  )

  it.effect("gives a shared checkout the project's own folder, even with no commits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees
      const projectPath = yield* emptyRepository
      const created = yield* worktrees.create({
        sessionId: nextSessionId(),
        projectPath,
        type: "shared"
      })
      assert.deepStrictEqual(created.checkout, { type: "shared", path: projectPath })
      yield* created.discard
      assert.strictEqual(yield* fs.exists(projectPath), true)
      assert.deepStrictEqual(yield* branches(projectPath), [])
    })
  )

  it.effect("refuses a repository with no commits, and leaves nothing behind", () =>
    Effect.gen(function* () {
      const worktrees = yield* Worktrees
      const projectPath = yield* emptyRepository
      const sessionId = nextSessionId()
      const error = yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.flip)
      assert.instanceOf(error, RepositoryHasNoCommits)
      assert.strictEqual(error.path, projectPath)
      assert.deepStrictEqual(yield* branches(projectPath), [])
      assert.deepStrictEqual(yield* worktreePaths(projectPath), [projectPath])
    })
  )

  it.effect("refuses a project whose repository is gone, even inside another one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees
      const outer = yield* seedRepository
      const projectPath = `${outer}/inner`
      yield* fs.makeDirectory(projectPath)
      for (const type of ["worktree", "shared"] as const) {
        const error = yield* worktrees
          .create({ sessionId: nextSessionId(), projectPath, type })
          .pipe(Effect.flip)
        assert.instanceOf(error, NotGitRepository)
        assert.strictEqual(error.path, projectPath)
      }
    })
  )

  it.effect("leaves a session's existing worktree alone when asked for it again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees
      const { sessionId, projectPath, checkout } = yield* createWorktree(yield* seedRepository)
      yield* writeFile(checkout.path, "work.md")
      const again = worktrees.create({ sessionId, projectPath }).pipe(Effect.flip)
      assert.instanceOf(yield* again, WorktreeAlreadyExists)
      assert.strictEqual(yield* fs.exists(`${checkout.path}/work.md`), true)

      // Nor when its folder is gone but its branch is not.
      yield* fs.remove(checkout.path, { recursive: true })
      assert.instanceOf(yield* again, WorktreeAlreadyExists)
      assert.deepStrictEqual(yield* branches(projectPath), [checkout.branch, "main"])
    })
  )

  it.effect(
    "makes many worktrees of one repository at once",
    () =>
      Effect.gen(function* () {
        const worktrees = yield* Worktrees
        const projectPath = yield* seedRepository
        const linked = `${yield* tempFolder}/linked`
        yield* (yield* Git).run(projectPath, ["worktree", "add", "--quiet", "--detach", linked])
        const sessions = Array.from({ length: 12 }, nextSessionId)
        const created = yield* interleaved(
          sessions.map((sessionId, index) =>
            worktrees.create({ sessionId, projectPath: index % 2 === 0 ? projectPath : linked })
          )
        )
        assert.deepStrictEqual(
          created.map(({ checkout }) => checkout),
          yield* Effect.forEach(sessions, expectedCheckout)
        )
        const commit = yield* head(projectPath)
        for (const { checkout } of created) {
          assert.strictEqual(yield* head(checkout.path), commit)
        }
        assert.strictEqual((yield* worktreePaths(projectPath)).length, 14)
      }),
    slow
  )

  it.effect("leaves nothing behind when the branch cannot be made", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      // A branch called `kunkodo` leaves no room for `kunkodo/<session id>`.
      yield* git.run(projectPath, ["branch", "kunkodo"])
      const sessionId = nextSessionId()
      const error = yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.flip)
      assert.instanceOf(error, GitCommandFailed)
      assert.strictEqual(error.operation, "worktree add")
      assert.match(error.stderr, /'refs\/heads\/kunkodo' exists/)
      yield* git.run(projectPath, ["branch", "--delete", "kunkodo"])
      yield* assertNothingLeft(projectPath, sessionId)
    })
  )

  it.effect("leaves nothing behind when the files cannot be checked out", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      yield* commitFile(projectPath, ".gitattributes", "*.bin filter=broken")
      yield* commitFile(projectPath, "file.bin")
      yield* git.run(projectPath, ["config", "filter.broken.smudge", "false"])
      yield* git.run(projectPath, ["config", "filter.broken.required", "true"])
      const sessionId = nextSessionId()
      const error = yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.flip)
      assert.instanceOf(error, GitCommandFailed)
      assert.match(error.stderr, /smudge filter broken failed/)
      yield* assertNothingLeft(projectPath, sessionId)
    })
  )

  it.effect("runs the repository's post-checkout hook in the new worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const projectPath = yield* seedRepository
      const commit = yield* head(projectPath)
      yield* installHook(projectPath, 'echo "$1 $2 $3" > from-hook')
      const { checkout, hookFailure } = yield* createWorktree(projectPath)
      assert.strictEqual(hookFailure, undefined)
      assert.strictEqual(
        yield* fs.readFileString(`${checkout.path}/from-hook`),
        `${"0".repeat(commit.length)} ${commit} 1\n`
      )
    })
  )

  it.effect("keeps the worktree when the hook fails, and passes on what it said", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const projectPath = yield* seedRepository
      yield* installHook(projectPath, "echo no node_modules here; exit 7")
      const { checkout, hookFailure } = yield* createWorktree(projectPath)
      assert.strictEqual(hookFailure, "no node_modules here")
      assert.strictEqual(yield* git.run(checkout.path, ["status", "--porcelain"]), "")
    })
  )

  it.effect("discards a worktree, but not commits made on its branch", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      const unused = yield* createWorktree(projectPath)
      yield* unused.discard
      yield* assertNothingLeft(projectPath, unused.sessionId)
      yield* unused.discard

      const used = yield* createWorktree(projectPath)
      const commit = yield* commitFile(used.checkout.path, "work.md")
      yield* used.discard
      assert.deepStrictEqual(yield* worktreePaths(projectPath), [projectPath])
      assert.strictEqual(yield* head(projectPath, used.checkout.branch), commit)
    })
  )
})

layer(testGit())("Worktrees.create, when the data directory cannot be written", (it) => {
  it.effect("fails with a typed error and leaves the repository alone", () =>
    Effect.gen(function* () {
      const config = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      // A file where the folder should be.
      yield* fs.writeFileString(config.dataDir, "")
      const error = yield* worktrees
        .create({ sessionId: nextSessionId(), projectPath })
        .pipe(Effect.flip)
      assert.instanceOf(error, WorktreeFolderError)
      assert.deepStrictEqual(yield* branches(projectPath), ["main"])
    })
  )
})

layer(testGit(), { excludeTestServices: true })("Worktrees.create, in real time", (it) => {
  it.effect("leaves nothing behind when interrupted while files are checked out", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      const marker = `${yield* tempFolder}/started`
      yield* commitFile(projectPath, ".gitattributes", "*.bin filter=slow")
      yield* commitFile(projectPath, "file.bin")
      yield* git.run(projectPath, [
        "config",
        "filter.slow.smudge",
        `touch '${marker}'; exec sleep 60`
      ])
      const sessionId = nextSessionId()
      const creating = yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.forkChild)
      yield* waitForFile(marker)
      yield* Fiber.interrupt(creating)
      yield* assertNothingLeft(projectPath, sessionId)
    })
  )

  it.effect("when interrupted while the hook runs, leaves only what the hook made", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      const folder = yield* tempFolder
      for (const hookMakesFile of [false, true]) {
        const marker = `${folder}/started-${hookMakesFile}`
        const file = hookMakesFile ? "touch from-hook; " : ""
        yield* installHook(projectPath, `${file}touch '${marker}'; exec sleep 60`)
        const sessionId = nextSessionId()
        const creating = yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.forkChild)
        yield* waitForFile(marker)
        yield* Fiber.interrupt(creating)
        if (hookMakesFile) {
          const { path, branch } = yield* expectedCheckout(sessionId)
          assert.strictEqual(yield* fs.exists(`${path}/from-hook`), true)
          assert.deepStrictEqual(yield* branches(projectPath), [branch, "main"])
        } else {
          yield* assertNothingLeft(projectPath, sessionId)
        }
      }
    })
  )

  it.effect("can be interrupted while it waits for another creation, which carries on", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      const folder = yield* tempFolder
      yield* installHook(
        projectPath,
        `touch '${folder}/started'; while [ ! -e '${folder}/go' ]; do sleep 0.01; done`
      )
      const first = yield* worktrees
        .create({ sessionId: nextSessionId(), projectPath })
        .pipe(Effect.forkChild)
      yield* waitForFile(`${folder}/started`)
      const second = yield* worktrees
        .create({ sessionId: nextSessionId(), projectPath })
        .pipe(Effect.forkChild)
      // Long enough for the second to be waiting. If it is not there yet, the
      // test still holds, but tests less.
      yield* Effect.sleep("200 millis")
      yield* Fiber.interrupt(second)
      yield* writeFile(folder, "go")
      const { checkout } = yield* Fiber.join(first)
      assert.strictEqual(yield* git.run(checkout.path, ["status", "--porcelain"]), "")
      assert.strictEqual((yield* worktreePaths(projectPath)).length, 2)
    })
  )

  it.effect("does not wait for a process that the hook leaves running", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* installHook(projectPath, "sleep 60 &")
      const { hookFailure } = yield* createWorktree(projectPath)
      assert.strictEqual(hookFailure, undefined)
    }).pipe(Effect.timeout("10 seconds"))
  )
})

layer(testGit())("Worktrees.remove", (it) => {
  it.effect("removes the worktree, and the branch when it has no commits of its own", () =>
    Effect.gen(function* () {
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "deleted" })
      yield* assertNothingLeft(session.projectPath, session.sessionId)
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "missing" })
    })
  )

  it.effect("keeps the branch while it has commits that are nowhere else", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      const commit = yield* commitFile(session.checkout.path, "work.md")
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "kept" })
      assert.strictEqual(yield* head(session.projectPath, session.checkout.branch), commit)
      assert.deepStrictEqual(yield* worktreePaths(session.projectPath), [session.projectPath])

      // Once they are merged, removing again deletes the branch.
      yield* git.run(session.projectPath, ["merge", "--quiet", session.checkout.branch])
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "deleted" })
    })
  )

  it.effect("keeps one of two branches that hold the same commits, removed at once", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      const first = yield* createWorktree(projectPath)
      const second = yield* createWorktree(projectPath)
      const commit = yield* commitFile(first.checkout.path, "work.md")
      yield* git.run(second.checkout.path, ["reset", "--quiet", "--hard", commit])
      const removed = yield* interleaved([worktrees.remove(first), worktrees.remove(second)])
      assert.deepStrictEqual(removed.map(({ branch }) => branch).toSorted(), ["deleted", "kept"])
      assert.strictEqual((yield* branches(projectPath)).length, 2)
    })
  )

  it.effect("keeps a branch that is checked out somewhere else", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      yield* git.run(session.checkout.path, ["checkout", "--quiet", "--detach"])
      yield* git.run(session.projectPath, ["checkout", "--quiet", session.checkout.branch])
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "kept" })
    })
  )

  it.effect("leaves a branch alone that the agent renamed", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      yield* git.run(session.checkout.path, ["branch", "--move", "better-name"])
      yield* commitFile(session.checkout.path, "work.md")
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "missing" })
      assert.deepStrictEqual(yield* branches(session.projectPath), ["better-name", "main"])
    })
  )

  it.effect("refuses while there are changed, staged or untracked files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      // The check must not depend on what the user's `git status` shows.
      yield* git.run(projectPath, ["config", "status.showUntrackedFiles", "no"])
      const session = yield* createWorktree(projectPath)
      const { path } = session.checkout

      const assertRefused = Effect.fn("assertRefused")(function* () {
        const error = yield* worktrees.remove(session).pipe(Effect.flip)
        assert.instanceOf(error, WorktreeHasUncommittedChanges)
        assert.deepStrictEqual(errorFields(error), {
          _tag: "WorktreeHasUncommittedChanges",
          sessionId: session.sessionId,
          path
        })
      })

      const untracked = yield* writeFile(path, "new folder/untracked.md")
      yield* assertRefused()
      assert.strictEqual(yield* fs.exists(untracked), true)
      yield* git.run(path, ["add", "--all"])
      yield* assertRefused()
      yield* git.run(path, ["reset", "--quiet", "--hard"])
      yield* writeFile(path, "README.md", "changed")
      yield* assertRefused()
      yield* git.run(path, ["checkout", "--quiet", "README.md"])

      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "deleted" })
    })
  )

  it.effect("deletes files the repository ignores", () =>
    Effect.gen(function* () {
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      yield* commitFile(projectPath, ".gitignore", "node_modules")
      const session = yield* createWorktree(projectPath)
      yield* writeFile(session.checkout.path, "node_modules/a/index.js")
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "deleted" })
      yield* assertNothingLeft(projectPath, session.sessionId)
    })
  )

  it.effect("refuses while the worktree is on a commit that is on no branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      yield* git.run(session.checkout.path, ["checkout", "--quiet", "--detach"])
      const commit = yield* commitFile(session.checkout.path, "detached.md")

      const assertRefused = Effect.fn("assertRefused")(function* () {
        const error = yield* worktrees.remove(session).pipe(Effect.flip)
        assert.instanceOf(error, WorktreeHasDetachedCommits)
        assert.strictEqual(error.commit, commit)
      })
      yield* assertRefused()
      // Deleting the folder by hand does not lose the commit either.
      yield* fs.remove(session.checkout.path, { recursive: true })
      yield* assertRefused()

      yield* git.run(session.projectPath, ["branch", "rescued", commit])
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "deleted" })
    })
  )

  it.effect("finishes the removal of a folder deleted by hand, and only that one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      // One of the user's own worktrees, whose folder is away for now.
      const away = `${yield* tempFolder}/away`
      yield* git.run(projectPath, ["worktree", "add", "--quiet", "--detach", away])
      yield* fs.remove(away, { recursive: true })

      const session = yield* createWorktree(projectPath)
      const commit = yield* commitFile(session.checkout.path, "work.md")
      yield* fs.remove(session.checkout.path, { recursive: true })
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "kept" })
      assert.deepStrictEqual(yield* worktreePaths(projectPath), [projectPath, away])
      assert.strictEqual(yield* head(projectPath, session.checkout.branch), commit)
    })
  )

  it.effect("copes when the user deleted the folder and pruned it from git", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      yield* fs.remove(session.checkout.path, { recursive: true })
      yield* git.run(session.projectPath, ["worktree", "prune"])
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "deleted" })
      yield* assertNothingLeft(session.projectPath, session.sessionId)
    })
  )

  it.effect("refuses a folder that git does not know as a worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      yield* worktrees.remove(session)
      const file = yield* writeFile(session.checkout.path, "someone-elses.md")
      const error = yield* worktrees.remove(session).pipe(Effect.flip)
      assert.instanceOf(error, WorktreeNotLinked)
      assert.strictEqual(yield* fs.exists(file), true)
    })
  )

  it.effect("passes on git's refusal to remove a worktree the user locked", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const worktrees = yield* Worktrees
      const session = yield* createWorktree(yield* seedRepository)
      yield* git.run(session.projectPath, ["worktree", "lock", session.checkout.path])
      const error = yield* worktrees.remove(session).pipe(Effect.flip)
      assert.instanceOf(error, GitCommandFailed)
      assert.match(error.stderr, /locked/)
      assert.strictEqual(yield* fs.exists(session.checkout.path), true)
    })
  )

  it.effect(
    "with submodules, removes the worktree unless they were cloned into it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const git = yield* Git
        const worktrees = yield* Worktrees
        const projectPath = yield* seedRepository
        const allowFile = ["-c", "protocol.file.allow=always"]
        const inner = yield* seedRepository
        yield* git.run(projectPath, [...allowFile, "submodule", "--quiet", "add", inner, "inner"])
        yield* commitFile(projectPath, "after.md")

        const unused = yield* createWorktree(projectPath)
        assert.deepStrictEqual(yield* worktrees.remove(unused), { branch: "deleted" })

        const used = yield* createWorktree(projectPath)
        const { path } = used.checkout
        yield* git.run(path, [...allowFile, "submodule", "--quiet", "update", "--init"])
        // The outer repository has the submodule's new commit, and is clean, but
        // the commit itself is only in the worktree's own clone.
        yield* commitFile(`${path}/inner`, "work.md")
        yield* commitFile(path, "outer.md")
        const error = yield* worktrees.remove(used).pipe(Effect.flip)
        assert.instanceOf(error, WorktreeHasSubmodules)
        assert.strictEqual(yield* fs.exists(`${path}/inner/work.md`), true)

        // What the error says to do works.
        yield* git.run(projectPath, ["worktree", "remove", "--force", path])
        assert.deepStrictEqual(yield* worktrees.remove(used), { branch: "kept" })
      }),
    slow
  )

  it.effect("works in a project that is a submodule", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const worktrees = yield* Worktrees
      const outer = yield* seedRepository
      const inner = yield* seedRepository
      yield* git.run(outer, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "--quiet",
        "add",
        inner,
        "inner"
      ])
      const session = yield* createWorktree(`${outer}/inner`)
      yield* writeFile(session.checkout.path, "new.md")
      const error = yield* worktrees.remove(session).pipe(Effect.flip)
      assert.instanceOf(error, WorktreeHasUncommittedChanges)
      yield* commitFile(session.checkout.path, "new.md")
      assert.deepStrictEqual(yield* worktrees.remove(session), { branch: "kept" })
    })
  )

  it.effect(
    "removes and creates worktrees of one repository at once",
    () =>
      Effect.gen(function* () {
        const worktrees = yield* Worktrees
        const projectPath = yield* seedRepository
        const old = yield* Effect.forEach(Array.from({ length: 6 }), () =>
          createWorktree(projectPath)
        )
        const [removed] = yield* Effect.all(
          [
            interleaved(old.map((session) => worktrees.remove(session))),
            interleaved(
              old.map(() => worktrees.create({ sessionId: nextSessionId(), projectPath }))
            )
          ],
          { concurrency: "unbounded" }
        )
        assert.deepStrictEqual(
          removed.map(({ branch }) => branch),
          old.map(() => "deleted")
        )
        assert.strictEqual((yield* worktreePaths(projectPath)).length, 7)
        assert.strictEqual((yield* branches(projectPath)).length, 7)
      }),
    slow
  )
})
