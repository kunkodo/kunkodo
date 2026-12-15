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
        const unreachable = yield* git(projectPath, "fsck", "--unreachable", "--no-progress")
        assert.notInclude(unreachable, blob)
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
  it.effect("keeps what a hook made, and a commit of its own", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      yield* installHook(projectPath, "echo something > from-hook")
      const dirty = yield* createWorktree(projectPath)
      yield* dirty.discard
      assert.isTrue(yield* exists(`${dirty.checkout.path}/from-hook`))
      assert.isTrue(yield* hasBranch(projectPath, dirty.checkout.branch))

      yield* installHook(
        projectPath,
        `[ -z "$HOOKED" ] || exit 0
export HOOKED=1
git checkout --quiet --detach && git commit --quiet --allow-empty --message 'From the hook'`
      )
      const detached = yield* createWorktree(projectPath)
      const commit = yield* head(detached.checkout.path)
      assert.notStrictEqual(commit, yield* head(projectPath))
      yield* detached.discard
      assert.isTrue(yield* exists(detached.checkout.path))
      assert.strictEqual(yield* head(detached.checkout.path), commit)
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
