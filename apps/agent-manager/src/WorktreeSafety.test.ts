import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { SessionId, WorktreeHasUncommittedChanges } from "@kunkodo/protocol"
import { Effect, FileSystem, Path, Result } from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { Git, GitCommandFailed } from "./Git.ts"
import {
  commitFile,
  installHook,
  interference,
  seedRepository,
  tempFolder,
  testGit,
  testGitWithLineBreak,
  writeFile
} from "./TestGit.ts"
import {
  type WorktreeCheckout,
  WorktreeAlreadyExists,
  WorktreeChangedByHook,
  WorktreeHasHiddenWork,
  WorktreeHasSubmodules,
  WorktreeNotLinked,
  Worktrees
} from "./Worktrees.ts"

// What `Worktrees` must never do: lose something that is nowhere else. Each
// test checks first that the work is still there, then what the service said.

let count = 0
const nextSessionId = () =>
  SessionId.make(`01a2774f-138b-7000-a000-${String(++count).padStart(12, "0")}`)

interface TestSession {
  readonly sessionId: SessionId
  readonly projectPath: string
  readonly checkout: WorktreeCheckout
  readonly discard: Effect.Effect<void>
}

const createWorktree = Effect.fn("createWorktree")(function* (
  projectPath: string,
  sessionId: SessionId = nextSessionId()
) {
  const worktrees = yield* Worktrees
  const { checkout, discard } = yield* worktrees.create({ sessionId, projectPath })
  if (checkout.type !== "worktree") return yield* Effect.die("Expected a worktree")
  const session: TestSession = { sessionId, projectPath, checkout, discard }
  return session
})

/** Where the worktree of a session that does not exist yet will be. */
const futurePath = Effect.fn("futurePath")(function* (sessionId: SessionId) {
  const { checkout } = yield* createWorktree(yield* seedRepository)
  const path = yield* Path.Path
  return path.join(path.dirname(checkout.path), sessionId)
})

/** Removes a session's worktree, and gives the error, or what was done. */
const tryRemove = Effect.fn("tryRemove")(function* (session: Omit<TestSession, "discard">) {
  const worktrees = yield* Worktrees
  return Result.merge(yield* worktrees.remove(session).pipe(Effect.result))
})

const git = Effect.fn("git")(function* (directory: string, ...args: ReadonlyArray<string>) {
  return yield* (yield* Git).run(directory, args)
})

/** Git is expected to stop halfway, as in a conflict. */
const gitStops = (directory: string, ...args: ReadonlyArray<string>) =>
  git(directory, ...args).pipe(Effect.flip)

const line = (output: string) => output.replace(/\n$/, "")

const head = (directory: string, ref: string = "HEAD") =>
  git(directory, "rev-parse", ref).pipe(Effect.map(line))

const exists = Effect.fn("exists")(function* (file: string) {
  return yield* (yield* FileSystem.FileSystem).exists(file)
})

const read = Effect.fn("read")(function* (file: string) {
  return yield* (yield* FileSystem.FileSystem).readFileString(file)
})

const hasBranch = (repository: string, branch: string) =>
  git(repository, "for-each-ref", `refs/heads/${branch}`).pipe(Effect.map((out) => out !== ""))

/** Runs an effect once, right before or after the service's next such git command. */
const interfere = Effect.fn("interfere")(function* <E, R>(
  when: "before" | "after",
  command: string,
  run: Effect.Effect<unknown, E, R>
) {
  const context = yield* Effect.context<R>()
  interference.next = { when, command, run: Effect.provideContext(run, context) }
})

/** Fails if the service left it to git to refuse. */
const refusedBeforeGit = Effect.fn("refusedBeforeGit")(function* (session: TestSession) {
  yield* interfere("before", "worktree remove", Effect.void)
  const result = yield* tryRemove(session)
  assert.isDefined(interference.next, "git was asked to remove the worktree")
  interference.next = undefined
  return result
})

const assertInterfered = () => assert.isUndefined(interference.next, "the command did not run")

/** For tests that run a great many git commands, on a busy machine. */
const slow = 30_000

const allowFile = ["-c", "protocol.file.allow=always"]

layer(testGit())("Worktrees, ownership", (it) => {
  it.effect("does not remove another worktree that took the place of a moved one", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { path } = session.checkout
      const moved = `${yield* tempFolder}/moved`
      yield* git(session.projectPath, "worktree", "move", path, moved)
      yield* git(session.projectPath, "worktree", "add", "--quiet", "-b", "other", path)

      const result = yield* tryRemove(session)
      assert.isTrue(yield* exists(`${path}/README.md`))
      assert.isTrue(yield* exists(`${moved}/README.md`))
      assert.isTrue(yield* hasBranch(session.projectPath, session.checkout.branch))
      assert.instanceOf(result, WorktreeNotLinked)
    })
  )

  it.effect("does not take a moved worktree for one that is gone, and says where it is", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const moved = `${yield* tempFolder}/moved`
      yield* git(session.projectPath, "worktree", "move", session.checkout.path, moved)
      const result = yield* tryRemove(session)
      assert.isTrue(yield* exists(`${moved}/README.md`))
      assert.instanceOf(result, WorktreeNotLinked)
      assert.include(result.message, moved)
    })
  )

  it.effect("refuses a record whose path or branch is not the session's", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      const session = yield* createWorktree(projectPath)
      const other = `${yield* tempFolder}/other`
      yield* git(projectPath, "worktree", "add", "--quiet", "-b", "other", other)
      const wrongPath = yield* tryRemove({
        ...session,
        checkout: { ...session.checkout, path: other }
      })
      assert.isTrue(yield* exists(`${other}/README.md`))
      assert.instanceOf(wrongPath, WorktreeNotLinked)

      yield* git(projectPath, "branch", "unrelated")
      const wrongBranch = yield* tryRemove({
        ...session,
        checkout: { ...session.checkout, branch: "unrelated" }
      })
      assert.isTrue(yield* hasBranch(projectPath, "unrelated"))
      assert.instanceOf(wrongBranch, WorktreeNotLinked)
      assert.isTrue(yield* exists(`${session.checkout.path}/README.md`))

      // Nor for a session that never had a worktree.
      const sessionId = nextSessionId()
      const fabricated = yield* tryRemove({ ...session, sessionId })
      assert.isTrue(yield* exists(`${session.checkout.path}/README.md`))
      assert.instanceOf(fabricated, WorktreeNotLinked)
    })
  )

  it.effect("does not remove a worktree that does not hold this session's mark", () =>
    Effect.gen(function* () {
      const sessionId = nextSessionId()
      const path = yield* futurePath(sessionId)
      const projectPath = yield* seedRepository
      const branch = `kunkodo/${sessionId}`
      yield* git(projectPath, "worktree", "add", "--quiet", "-b", branch, path)
      const result = yield* tryRemove({
        sessionId,
        projectPath,
        checkout: { type: "worktree", path, branch, removed: false }
      })
      assert.isTrue(yield* exists(`${path}/README.md`))
      assert.isTrue(yield* hasBranch(projectPath, branch))
      assert.instanceOf(result, WorktreeNotLinked)
    })
  )

  it.effect("does not remove what was put in the place of the worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const projectPath = yield* seedRepository
      const put: Record<string, (path: string) => Effect.Effect<unknown, unknown, Git>> = {
        folder: (path) => Effect.orDie(fs.makeDirectory(path)),
        repository: (path) => git(projectPath, "clone", "--quiet", projectPath, path)
      }
      for (const [name, replace] of Object.entries(put)) {
        const session = yield* createWorktree(projectPath)
        const { path } = session.checkout
        yield* fs.rename(path, `${yield* tempFolder}/moved`)
        yield* replace(path)
        const result = yield* tryRemove(session)
        assert.isTrue(yield* exists(path), name)
        assert.instanceOf(result, WorktreeNotLinked, name)
      }
    })
  )

  it.effect("does not remove a copy of the worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = yield* createWorktree(yield* seedRepository)
      const { path } = session.checkout
      const moved = `${yield* tempFolder}/moved`
      yield* git(session.projectPath, "worktree", "move", path, moved)
      yield* fs.copy(moved, path)
      const result = yield* tryRemove(session)
      assert.isTrue(yield* exists(`${path}/README.md`))
      assert.isTrue(yield* exists(`${moved}/README.md`))
      assert.instanceOf(result, WorktreeNotLinked)
    })
  )

  it.effect("discards nothing but the worktree it made", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { path, branch } = session.checkout
      const moved = `${yield* tempFolder}/moved`
      yield* git(session.projectPath, "worktree", "move", path, moved)
      const file = yield* writeFile(path, "unrelated.md")
      yield* session.discard
      assert.isTrue(yield* exists(file))
      assert.strictEqual(yield* git(moved, "symbolic-ref", "HEAD"), `refs/heads/${branch}\n`)
      assert.strictEqual(yield* head(moved), yield* head(session.projectPath))
    })
  )

  it.effect(
    "leaves a folder alone that appears while it creates the worktree",
    () =>
      Effect.gen(function* () {
        const worktrees = yield* Worktrees
        const projectPath = yield* seedRepository
        for (const command of ["worktree list", "for-each-ref", "worktree add"]) {
          const sessionId = nextSessionId()
          const path = yield* futurePath(sessionId)
          yield* interfere(
            command === "worktree add" ? "before" : "after",
            command,
            writeFile(path, "unrelated.md")
          )
          const result = Result.merge(
            yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.result)
          )
          assertInterfered()
          assert.isTrue(yield* exists(`${path}/unrelated.md`), command)
          if (command === "worktree add") assert.instanceOf(result, GitCommandFailed)
          else assert.instanceOf(result, WorktreeAlreadyExists)
          assert.isFalse(yield* hasBranch(projectPath, `kunkodo/${sessionId}`))
        }
      }),
    slow
  )

  it.effect("does not take another repository for the session's worktree", () =>
    Effect.gen(function* () {
      const worktrees = yield* Worktrees
      const projectPath = yield* seedRepository
      const other = yield* seedRepository
      const sessionId = nextSessionId()
      const path = yield* futurePath(sessionId)
      yield* interfere("before", "worktree add", git(other, "clone", "--quiet", other, path))
      const result = Result.merge(
        yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.result)
      )
      assertInterfered()
      assert.isTrue(yield* exists(`${path}/.git/HEAD`))
      assert.instanceOf(result, GitCommandFailed)
    })
  )
})

layer(testGit())("Worktrees, work that git status does not show", (it) => {
  it.effect(
    "finds changes in files that git was told not to look at",
    () =>
      Effect.gen(function* () {
        const projectPath = yield* seedRepository
        yield* commitFile(projectPath, "folder/second file.md")
        const fs = yield* FileSystem.FileSystem
        const ways: ReadonlyArray<
          readonly [string, (path: string) => Effect.Effect<unknown, unknown, Git>]
        > = [
          [
            "assume",
            (path) => git(path, "update-index", "--assume-unchanged", "folder/second file.md")
          ],
          ["skip", (path) => git(path, "update-index", "--skip-worktree", "folder/second file.md")]
        ]
        for (const [name, hide] of ways) {
          const session = yield* createWorktree(projectPath)
          const { path } = session.checkout
          yield* hide(path)
          const file = yield* writeFile(path, "folder/second file.md", "changed")
          assert.strictEqual(yield* git(path, "status", "--porcelain"), "")
          const result = yield* tryRemove(session)
          assert.strictEqual(yield* read(file), "changed", name)
          assert.instanceOf(result, WorktreeHasHiddenWork)
          assert.include(result.message, "folder/second file.md")

          // Nothing is lost once it is changed back, or is not there at all.
          yield* name === "assume" ? writeFile(path, "folder/second file.md") : fs.remove(file)
          assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })
        }
      }),
    slow
  )

  it.effect("finds changes when the user's config has git assume that nothing changed", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* git(projectPath, "config", "core.ignoreStat", "true")
      const session = yield* createWorktree(projectPath)
      const { path } = session.checkout
      const file = yield* writeFile(path, "README.md", "changed")
      const first = yield* tryRemove(session)
      assert.strictEqual(yield* read(file), "changed")
      assert.instanceOf(first, WorktreeHasUncommittedChanges)
    })
  )

  it.effect("accepts what a clean filter hides, and a sparse checkout", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* commitFile(projectPath, ".gitattributes", "*.txt filter=lower")
      yield* commitFile(projectPath, "folder/text.txt", "text")
      yield* git(projectPath, "config", "filter.lower.clean", "tr A-Z a-z")
      const session = yield* createWorktree(projectPath)
      yield* writeFile(session.checkout.path, "folder/text.txt", "TEXT")
      assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })

      const sparse = yield* createWorktree(projectPath)
      yield* git(sparse.checkout.path, "sparse-checkout", "set", "nothing")
      assert.isFalse(yield* exists(`${sparse.checkout.path}/folder/text.txt`))
      assert.deepStrictEqual(yield* tryRemove(sparse), { branch: "deleted" })
    })
  )

  it.effect(
    "refuses while a git operation is unfinished",
    () =>
      Effect.gen(function* () {
        const projectPath = yield* seedRepository
        yield* commitFile(projectPath, "shared.md", "one")
        yield* git(projectPath, "branch", "start")
        yield* commitFile(projectPath, "shared.md", "two")
        yield* git(projectPath, "checkout", "--quiet", "-b", "side", "start")
        yield* commitFile(projectPath, "side.md")
        yield* git(projectPath, "checkout", "--quiet", "main")
        const patches = yield* tempFolder
        yield* git(projectPath, "format-patch", "--quiet", "-1", "start", "-o", patches)
        const patch = `${patches}/0001-Add-shared.md.patch`

        // Each leaves a clean status, with the operation, and for the first two
        // an autostash with the only copy of a change, in git's own files.
        const operations: Record<string, (path: string) => Effect.Effect<unknown, unknown, Git>> = {
          merge: (path) =>
            git(path, "merge", "--quiet", "--autostash", "--no-commit", "-s", "ours", "side"),
          "merge, nothing set aside": (path) =>
            git(path, "merge", "--quiet", "--no-commit", "-s", "ours", "side"),
          "autostash alone": (path) =>
            head(path).pipe(
              Effect.flatMap((commit) => git(path, "update-ref", "MERGE_AUTOSTASH", commit))
            ),
          rebase: (path) => gitStops(path, "rebase", "--autostash", "--exec", "false", "HEAD~1"),
          "cherry-pick": (path) =>
            gitStops(path, "cherry-pick", "start").pipe(
              Effect.andThen(git(path, "reset", "--quiet")),
              Effect.andThen(git(path, "checkout", "--quiet", "--", ".")),
              Effect.andThen(head(path, "start")),
              Effect.flatMap((commit) => git(path, "update-ref", "CHERRY_PICK_HEAD", commit))
            ),
          // The first one conflicts and is settled. The second is still to come.
          "cherry-pick of several": (path) =>
            gitStops(path, "cherry-pick", "start", "side").pipe(
              Effect.andThen(git(path, "commit", "--quiet", "--all", "--message", "Settled"))
            ),
          revert: (path) =>
            head(path).pipe(
              Effect.flatMap((commit) => git(path, "update-ref", "REVERT_HEAD", commit))
            ),
          bisect: (path) =>
            git(path, "bisect", "start").pipe(Effect.andThen(git(path, "bisect", "bad"))),
          am: (path) => gitStops(path, "am", "--quiet", patch)
        }
        for (const [name, start] of Object.entries(operations)) {
          const session = yield* createWorktree(projectPath)
          const { path } = session.checkout
          if (name === "merge" || name === "rebase") yield* writeFile(path, "README.md", "changed")
          yield* start(path)
          assert.strictEqual(yield* git(path, "status", "--porcelain"), "", name)
          const result = yield* tryRemove(session)
          assert.isTrue(yield* exists(`${path}/README.md`), name)
          assert.instanceOf(result, WorktreeHasHiddenWork, name)
        }
      }),
    slow
  )

  it.effect(
    "refuses when a folder is gone but git still holds work for it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const projectPath = yield* seedRepository
        const staged = yield* createWorktree(projectPath)
        const { path } = staged.checkout
        yield* writeFile(path, "README.md", "staged")
        yield* git(path, "add", "--all")
        yield* writeFile(path, "README.md", "changed again")
        const blob = (yield* git(path, "rev-parse", ":README.md")).trim()
        const moved = `${yield* tempFolder}/moved`
        yield* fs.rename(path, moved)
        const result = yield* tryRemove(staged)
        // Not `fsck`, which overlooks the index of another worktree before git 2.40.
        assert.notInclude(yield* git(projectPath, "prune", "-n", "--expire=now"), blob)
        assert.instanceOf(result, WorktreeHasHiddenWork)
        // Moved back, the worktree works again.
        yield* fs.rename(moved, path)
        assert.strictEqual(yield* git(path, "status", "--porcelain"), "MM README.md\n")

        const merging = yield* createWorktree(projectPath)
        yield* git(projectPath, "checkout", "--quiet", "-b", "side")
        yield* commitFile(projectPath, "side.md")
        yield* writeFile(merging.checkout.path, "README.md", "changed")
        yield* git(
          merging.checkout.path,
          "merge",
          "--quiet",
          "--autostash",
          "--no-commit",
          "-s",
          "ours",
          "side"
        )
        const gitDir = line(yield* git(merging.checkout.path, "rev-parse", "--absolute-git-dir"))
        const stash = yield* head(merging.checkout.path, "MERGE_AUTOSTASH")
        yield* fs.remove(merging.checkout.path, { recursive: true })
        const second = yield* tryRemove(merging)
        const kept = yield* (yield* Git).run(projectPath, ["rev-parse", "MERGE_AUTOSTASH"], {
          gitDir
        })
        assert.strictEqual(line(kept), stash)
        assert.instanceOf(second, WorktreeHasHiddenWork)
      }),
    slow
  )

  it.effect("lets git see a file that appears after the checks", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      // Git's own check follows this setting, so the service overrides it.
      yield* git(projectPath, "config", "status.showUntrackedFiles", "no")
      const session = yield* createWorktree(projectPath)
      yield* interfere("before", "worktree remove", writeFile(session.checkout.path, "late.md"))
      const result = yield* tryRemove(session)
      assertInterfered()
      assert.isTrue(yield* exists(`${session.checkout.path}/late.md`))
      assert.instanceOf(result, WorktreeHasUncommittedChanges)
    })
  )

  it.effect("does not believe the repository's file system monitor", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const projectPath = yield* seedRepository
      const folder = yield* tempFolder
      // A monitor that always says that nothing changed.
      const monitor = yield* writeFile(
        folder,
        "monitor",
        `#!/bin/sh\ntouch '${folder}/asked'\nprintf 'token\\0'\n`
      )
      yield* fs.chmod(monitor, 0o755)
      yield* git(projectPath, "config", "core.fsmonitor", monitor)
      const session = yield* createWorktree(projectPath)
      const file = yield* writeFile(session.checkout.path, "README.md", "changed")
      const result = yield* tryRemove(session)
      assert.isTrue(yield* exists(file))
      assert.instanceOf(result, WorktreeHasUncommittedChanges)
      assert.isFalse(yield* exists(`${folder}/asked`))
    })
  )
})

layer(testGit())("Worktrees, submodules and nested repositories", (it) => {
  it.effect(
    "finds a submodule's repository when git named its folder otherwise",
    () =>
      Effect.gen(function* () {
        const projectPath = yield* seedRepository
        const inner = yield* seedRepository
        yield* git(projectPath, ...allowFile, "submodule", "--quiet", "add", inner, "inner")
        yield* commitFile(projectPath, "after.md")
        // Another worktree whose folder has the same name: git calls the
        // session's own one something else.
        const sessionId = nextSessionId()
        const taken = `${yield* tempFolder}/${sessionId}`
        yield* git(projectPath, "worktree", "add", "--quiet", "--detach", taken)

        const session = yield* createWorktree(projectPath, sessionId)
        const { path } = session.checkout
        yield* git(path, ...allowFile, "submodule", "--quiet", "update", "--init")
        yield* commitFile(`${path}/inner`, "work.md")
        yield* commitFile(path, "outer.md")
        const result = yield* refusedBeforeGit(session)
        assert.isTrue(yield* exists(`${path}/inner/work.md`))
        assert.instanceOf(result, WorktreeHasSubmodules)

        // Deleting the folder leaves the submodule's commits in git's folder.
        yield* (yield* FileSystem.FileSystem).remove(path, { recursive: true })
        assert.instanceOf(yield* refusedBeforeGit(session), WorktreeHasSubmodules)
      }),
    slow
  )

  it.effect("finds a nested repository that was committed as a submodule", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { path } = session.checkout
      yield* git(path, "clone", "--quiet", yield* seedRepository, "nested repository")
      yield* commitFile(`${path}/nested repository`, "work.md")
      yield* git(path, "add", "nested repository")
      yield* git(path, "commit", "--quiet", "--message", "Nested")
      const result = yield* refusedBeforeGit(session)
      assert.isTrue(yield* exists(`${path}/nested repository/work.md`))
      assert.instanceOf(result, WorktreeHasSubmodules)
    })
  )
})

layer(testGit())("Worktrees, the session's branch", (it) => {
  it.effect("does not follow a branch that only stands for another", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { projectPath, checkout } = session
      const commit = yield* head(projectPath)
      yield* git(projectPath, "symbolic-ref", `refs/heads/${checkout.branch}`, "refs/heads/main")
      const result = yield* tryRemove(session)
      assert.strictEqual(yield* head(projectPath), commit)
      assert.deepStrictEqual(result, { branch: "kept" })
    })
  )

  it.effect("does not count a branch that only stands for the session's", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { projectPath, checkout } = session
      const commit = yield* commitFile(checkout.path, "work.md")
      yield* git(projectPath, "symbolic-ref", "refs/heads/alias", `refs/heads/${checkout.branch}`)
      const result = yield* tryRemove(session)
      assert.strictEqual(yield* head(projectPath, checkout.branch), commit)
      assert.deepStrictEqual(result, { branch: "kept" })
    })
  )

  it.effect("keeps a branch that is checked out at the last moment", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { projectPath, checkout } = session
      yield* interfere(
        "before",
        "branch -D",
        git(projectPath, "checkout", "--quiet", checkout.branch)
      )
      const result = yield* tryRemove(session)
      assertInterfered()
      assert.isTrue(yield* hasBranch(projectPath, checkout.branch))
      assert.deepStrictEqual(result, { branch: "kept" })
    })
  )

  it.effect("keeps a branch that is being rebased in another checkout", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      const { projectPath, checkout } = session
      yield* commitFile(checkout.path, "work.md")
      yield* git(projectPath, "merge", "--quiet", checkout.branch)
      yield* git(checkout.path, "checkout", "--quiet", "--detach")
      yield* git(projectPath, "checkout", "--quiet", checkout.branch)
      yield* gitStops(projectPath, "rebase", "--exec", "false", "HEAD~1")
      const result = yield* tryRemove(session)
      assert.isTrue(yield* hasBranch(projectPath, checkout.branch))
      assert.deepStrictEqual(result, { branch: "kept" })
      yield* git(projectPath, "rebase", "--continue")
    })
  )
})

layer(testGit())("Worktrees, a discarded session", (it) => {
  it.effect("keeps what a hook made", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* installHook(projectPath, "echo something > from-hook")
      const dirty = yield* createWorktree(projectPath)
      yield* dirty.discard
      assert.isTrue(yield* exists(`${dirty.checkout.path}/from-hook`))
      assert.isTrue(yield* hasBranch(projectPath, dirty.checkout.branch))
    })
  )
})

layer(testGitWithLineBreak)("Worktrees, in a folder with a line break in its name", (it) => {
  it.effect("creates and removes worktrees", () =>
    Effect.gen(function* () {
      const { dataDir } = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      assert.include(dataDir, "\n")
      const projectPath = yield* seedRepository
      const session = yield* createWorktree(projectPath)
      assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })
      const gone = yield* createWorktree(projectPath)
      yield* fs.remove(gone.checkout.path, { recursive: true })
      assert.deepStrictEqual(yield* tryRemove(gone), { branch: "deleted" })
    })
  )
})

layer(testGit())("Worktrees, content that git's index vouches for", (it) => {
  it.effect("finds a folder put in the place of a file that git does not look at", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const projectPath = yield* seedRepository
      for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
        const session = yield* createWorktree(projectPath)
        const { path } = session.checkout
        yield* git(path, "update-index", flag, "README.md")
        yield* fs.remove(`${path}/README.md`)
        const draft = yield* writeFile(path, "README.md/draft")
        const result = yield* tryRemove(session)
        assert.isTrue(yield* exists(draft), flag)
        assert.instanceOf(result, WorktreeHasUncommittedChanges)
      }
    })
  )

  it.effect("finds a change that left a file's size and time as they were", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const projectPath = yield* seedRepository
      yield* git(projectPath, "config", "core.trustctime", "false")
      const session = yield* createWorktree(projectPath)
      const { path } = session.checkout
      const file = `${path}/README.md`
      const then = new Date("2020-01-01T00:00:00Z")
      yield* fs.utimes(file, then, then)
      yield* git(path, "update-index", "--refresh")
      yield* fs.writeFileString(file, "readme.MD")
      yield* fs.utimes(file, then, then)
      assert.strictEqual(yield* git(path, "status", "--porcelain"), "")
      const result = yield* tryRemove(session)
      assert.strictEqual(yield* read(file), "readme.MD")
      assert.instanceOf(result, WorktreeHasHiddenWork)
      assert.include(result.message, "README.md")
    })
  )
})

layer(testGit())("Worktrees, refs of the worktree's own", (it) => {
  it.effect("refuses while a ref that only the worktree has holds a commit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const session = yield* createWorktree(yield* seedRepository)
      const { path, branch } = session.checkout
      yield* git(path, "checkout", "--quiet", "--detach")
      const commit = yield* commitFile(path, "saved.md")
      yield* git(path, "checkout", "--quiet", branch)
      for (const ref of ["refs/worktree/saved", "refs/bisect/saved", "refs/rewritten/saved"]) {
        yield* git(path, "update-ref", ref, commit)
        const result = yield* tryRemove(session)
        assert.isTrue(yield* exists(path), ref)
        assert.strictEqual(yield* head(path, ref), commit)
        assert.instanceOf(result, WorktreeHasHiddenWork)
        assert.include(result.message, ref)
        yield* git(path, "update-ref", "-d", ref)
      }
      yield* git(path, "update-ref", "refs/worktree/saved", commit)
      yield* fs.remove(path, { recursive: true })
      assert.instanceOf(yield* tryRemove(session), WorktreeHasHiddenWork)
    })
  )

  it.effect("does not take a tag or a branch for an unfinished operation", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_AUTOSTASH"]) {
        yield* git(projectPath, "tag", name)
        yield* git(projectPath, "branch", name)
      }
      const session = yield* createWorktree(projectPath)
      assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })
    })
  )

  it.effect("does not believe a history that was rewritten only in appearance", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* git(projectPath, "checkout", "--quiet", "-b", "other")
      const other = yield* commitFile(projectPath, "other.md")
      yield* git(projectPath, "checkout", "--quiet", "main")
      const pretend: Record<string, (commit: string) => Effect.Effect<unknown, unknown, Git>> = {
        replacement: (commit) => git(projectPath, "replace", "--graft", other, commit),
        graft: (commit) =>
          writeFile(projectPath, ".git/info/grafts", `${other} ${commit}\n`).pipe(
            Effect.provide(NodeServices.layer)
          )
      }
      for (const [name, start] of Object.entries(pretend)) {
        const session = yield* createWorktree(projectPath)
        const commit = yield* commitFile(session.checkout.path, `${name}.md`)
        yield* start(commit)
        const result = yield* tryRemove(session)
        assert.isTrue(yield* hasBranch(projectPath, session.checkout.branch), name)
        assert.deepStrictEqual(result, { branch: "kept" }, name)
        if (name === "replacement") yield* git(projectPath, "replace", "--delete", other)
      }
    })
  )
})

layer(testGit())("Worktrees, what is inside a folder that git passes over", (it) => {
  it.effect("finds files in the folder of a submodule that was never cloned", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      const inner = yield* seedRepository
      yield* git(projectPath, ...allowFile, "submodule", "--quiet", "add", inner, "inner")
      yield* commitFile(projectPath, "after.md")
      // With and without the file that makes it a submodule.
      for (const declared of [true, false]) {
        if (!declared) {
          yield* git(projectPath, "rm", "--quiet", "--cached", ".gitmodules")
          yield* git(projectPath, "commit", "--quiet", "--message", "Undeclared")
        }
        const session = yield* createWorktree(projectPath)
        const { path } = session.checkout
        const notes = yield* writeFile(path, "inner/notes.txt")
        assert.strictEqual(yield* git(path, "status", "--porcelain", "--untracked-files=all"), "")
        const result = yield* tryRemove(session)
        assert.isTrue(yield* exists(notes))
        assert.instanceOf(result, WorktreeHasSubmodules)
        assert.include(result.message, "/inner")
      }
    })
  )

  it.effect("finds a repository made inside a folder that the project has", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* commitFile(projectPath, "packages/one/index.ts")
      const session = yield* createWorktree(projectPath)
      const { path } = session.checkout
      const nested = `${path}/packages/one`
      yield* git(nested, "init", "--quiet", "--template=")
      const commit = yield* commitFile(nested, "index.ts", "an earlier version")
      yield* commitFile(nested, "index.ts", "packages/one/index.ts")
      assert.strictEqual(yield* git(path, "status", "--porcelain"), "")
      const result = yield* tryRemove(session)
      assert.isTrue(yield* exists(`${nested}/.git`))
      assert.strictEqual(yield* head(nested, "HEAD~1"), commit)
      assert.instanceOf(result, WorktreeHasSubmodules)
      assert.include(result.message, "/packages/one")
    })
  )
})

layer(testGit())("Worktrees, a hook that changes the new worktree", (it) => {
  // Whatever the hook did is left as it is: it may be work.
  const hooks = {
    "commits on a detached HEAD":
      "git checkout --quiet --detach && git commit --quiet --allow-empty --message Hook",
    "switches to another branch": "git checkout --quiet -b from-hook",
    "puts another worktree in its place": `here=$(pwd -P)
git worktree move "$here" "$here-moved" && cd "$here-moved" &&
git worktree add --quiet -b from-hook "$here"`,
    "puts another worktree on the same branch in its place": `here=$(pwd -P); other="$(dirname "$here")/other-$$"
branch=$(git symbolic-ref --short HEAD)
git checkout --quiet --detach && git worktree move "$here" "$here-moved" && cd "$here-moved" &&
git worktree add --quiet "$other" "$branch" && git worktree move "$other" "$here"`,
    "puts a worktree with the same name elsewhere": `here=$(pwd -P)
git worktree add --quiet --detach "$here-more/$(basename "$here")"`,
    "moves it away": `here=$(pwd -P); git worktree move "$here" "$here-moved"`
  }
  for (const [name, script] of Object.entries(hooks)) {
    for (const exitCode of [0, 3]) {
      it.effect(`fails, and deletes nothing, when it ${name} and exits with ${exitCode}`, () =>
        Effect.gen(function* () {
          const worktrees = yield* Worktrees
          const projectPath = yield* seedRepository
          // The hook runs for the worktrees and checkouts it makes too.
          yield* installHook(
            projectPath,
            `[ -z "$HOOKED" ] || exit 0\nexport HOOKED=1\n${script}\nexit ${exitCode}`
          )
          const sessionId = nextSessionId()
          const result = Result.merge(
            yield* worktrees.create({ sessionId, projectPath }).pipe(Effect.result)
          )
          const places = yield* git(projectPath, "worktree", "list", "--porcelain")
          const made = [...places.matchAll(/^worktree (.*)$/gm)].slice(1).map((match) => match[1]!)
          assert.strictEqual(made.length, name.startsWith("puts") ? 2 : 1)
          for (const path of made) {
            assert.isTrue(yield* exists(`${path}/README.md`))
            const adminFolder = line(yield* git(path, "rev-parse", "--absolute-git-dir"))
            assert.isFalse(yield* exists(`${adminFolder}/kunkodo-session`))
          }
          assert.isTrue(yield* hasBranch(projectPath, `kunkodo/${sessionId}`))
          assert.instanceOf(result, WorktreeChangedByHook)
        })
      )
    }
  }
})

layer(testGit())("Worktrees, ordinary clean-up", (it) => {
  it.effect("removes a worktree whose work was merged", () =>
    Effect.gen(function* () {
      const session = yield* createWorktree(yield* seedRepository)
      yield* commitFile(session.checkout.path, "work.md")
      yield* git(session.projectPath, "merge", "--quiet", session.checkout.branch)
      assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })
    })
  )

  it.effect("removes ignored folders, and the repositories in them", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* commitFile(projectPath, ".gitignore", "node_modules/")
      yield* commitFile(projectPath, "packages/one/index.ts")
      const session = yield* createWorktree(projectPath)
      const { path } = session.checkout
      yield* writeFile(path, "node_modules/a/index.js")
      yield* writeFile(path, "packages/one/node_modules/b/.git/HEAD")
      assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })
      assert.isFalse(yield* exists(path))
    })
  )

  it.effect("removes the worktree of a project on a detached HEAD", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* git(projectPath, "checkout", "--quiet", "--detach")
      const session = yield* createWorktree(projectPath)
      assert.deepStrictEqual(yield* tryRemove(session), { branch: "deleted" })
    })
  )

  it.effect("removes whole and sparse checkouts with a submodule that was never cloned", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      const inner = yield* seedRepository
      yield* commitFile(projectPath, "big/file.md")
      yield* git(projectPath, ...allowFile, "submodule", "--quiet", "add", inner, "inner")
      yield* commitFile(projectPath, "after.md")
      const whole = yield* createWorktree(projectPath)
      assert.isTrue(yield* exists(`${whole.checkout.path}/inner`))
      assert.deepStrictEqual(yield* tryRemove(whole), { branch: "deleted" })

      const sparse = yield* createWorktree(projectPath)
      yield* git(sparse.checkout.path, "sparse-checkout", "set", "small")
      assert.isFalse(yield* exists(`${sparse.checkout.path}/big`))
      assert.deepStrictEqual(yield* tryRemove(sparse), { branch: "deleted" })
    })
  )
})
