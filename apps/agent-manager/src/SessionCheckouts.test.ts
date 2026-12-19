import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import {
  NotGitRepository,
  SessionId,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import { type Duration, Effect, Fiber, FileSystem, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Git } from "./Git.ts"
import { Repositories } from "./Repositories.ts"
import { SessionCheckouts } from "./SessionCheckouts.ts"
import {
  commitFile,
  emptyRepository,
  installHook,
  isolatedGit,
  seedRepository,
  tempFolder,
  TestConfig,
  waitForFile,
  writeFile
} from "./test/TestGit.ts"
import { Worktrees } from "./Worktrees.ts"

let count = 0
const nextSessionId = () =>
  SessionId.make(`01a2774f-138b-7000-9000-${String(++count).padStart(12, "0")}`)

/** The start of a git command that never returns, and how often it was reached. */
const hang = { on: "nothing", count: 0 }

/** The real git, except for the command that hangs. */
const HangingGit = Layer.effect(
  Git,
  Effect.gen(function* () {
    const git = yield* Git
    return Git.of({
      runLimited: git.runLimited,
      run: (directory, args, options) =>
        Effect.suspend(() => {
          if (!args.join(" ").startsWith(hang.on)) return git.run(directory, args, options)
          hang.count++
          return Effect.never
        })
    })
  })
).pipe(Layer.provide(Git.layerWith(isolatedGit)))

/** Waits, in real time, until git hangs, and then past the limit that stops it. */
const passLimit = Effect.fn("passLimit")(function* (limit: Duration.Input) {
  const before = hang.count
  while (hang.count === before) yield* TestClock.withLive(Effect.sleep("10 millis"))
  yield* TestClock.adjust(limit)
})

const TestCheckouts = SessionCheckouts.layerNoDeps.pipe(
  Layer.provideMerge(Worktrees.layerNoDeps),
  Layer.provideMerge(Repositories.layerNoDeps),
  Layer.provideMerge(HangingGit),
  Layer.provideMerge(TestConfig),
  Layer.provideMerge(NodeServices.layer)
)

/** Creates a session's worktree, and gives what its removal needs. */
const createWorktree = Effect.fn("createWorktree")(function* (projectPath: string) {
  const checkouts = yield* SessionCheckouts
  const sessionId = nextSessionId()
  const { checkout } = yield* checkouts.create({ sessionId, projectPath, type: "worktree" })
  if (checkout.type !== "worktree") return yield* Effect.die("Expected a worktree")
  return { sessionId, projectPath, checkout }
})

/** The branches and the worktrees that a repository has. */
const contents = Effect.fn("contents")(function* (repository: string) {
  const git = yield* Git
  const branches = yield* git.run(repository, ["for-each-ref", "--format=%(refname:short)"])
  const worktrees = yield* git.run(repository, ["worktree", "list", "--porcelain"])
  return {
    branches: branches.trim().split("\n"),
    worktrees: [...worktrees.matchAll(/^worktree (.*)$/gm)].map((match) => match[1])
  }
})

/** A client gets a message that says what to do, and nothing that git or a hook wrote. */
const assertWorktreeError = (error: unknown, expected: RegExp) => {
  assert.instanceOf(error, WorktreeError)
  assert.match(error.message, expected)
  assert.notMatch(error.message, /fatal|secret/)
}

layer(TestCheckouts)("SessionCheckouts.create", (it) => {
  it.effect("makes a worktree or gives the project's own folder", () =>
    Effect.gen(function* () {
      const checkouts = yield* SessionCheckouts
      const projectPath = yield* seedRepository
      const { sessionId, checkout } = yield* createWorktree(projectPath)
      assert.strictEqual(checkout.branch, `kunkodo/${sessionId}`)
      const shared = yield* checkouts.create({
        sessionId: nextSessionId(),
        projectPath,
        type: "shared"
      })
      assert.deepStrictEqual(shared.checkout, { type: "shared", path: projectPath })
    })
  )

  it.effect("passes on what a failed hook wrote, and can discard the checkout", () =>
    Effect.gen(function* () {
      const checkouts = yield* SessionCheckouts
      const projectPath = yield* seedRepository
      yield* installHook(projectPath, "echo 'no node here' >&2; exit 3")
      const { hookFailure, discard } = yield* checkouts.create({
        sessionId: nextSessionId(),
        projectPath,
        type: "worktree"
      })
      assert.strictEqual(hookFailure, "no node here")
      yield* discard
      assert.deepStrictEqual(yield* contents(projectPath), {
        branches: ["main"],
        worktrees: [projectPath]
      })
    })
  )

  it.effect("says what to do when there is nothing to make a worktree from", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const checkouts = yield* SessionCheckouts
      const create = (projectPath: string) =>
        checkouts
          .create({ sessionId: nextSessionId(), projectPath, type: "worktree" })
          .pipe(Effect.flip)

      const missing = `${yield* tempFolder}/gone`
      const gone = yield* create(missing)
      assert.instanceOf(gone, NotGitRepository)
      assert.strictEqual(gone.path, missing)

      assertWorktreeError(yield* create(yield* emptyRepository), /no commits.*first commit/)

      const bare = yield* tempFolder
      yield* git.run(bare, ["init", "--quiet", "--bare"])
      assertWorktreeError(yield* create(bare), /bare git repository/)
    })
  )

  it.effect("does not pass on git's output when git fails", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const checkouts = yield* SessionCheckouts
      const projectPath = yield* seedRepository
      yield* commitFile(projectPath, ".gitattributes", "*.bin filter=broken")
      yield* commitFile(projectPath, "file.bin")
      yield* git.run(projectPath, ["config", "filter.broken.smudge", "echo secret >&2; exit 1"])
      yield* git.run(projectPath, ["config", "filter.broken.required", "true"])
      const error = yield* checkouts
        .create({ sessionId: nextSessionId(), projectPath, type: "worktree" })
        .pipe(Effect.flip)
      assertWorktreeError(error, /^git worktree add failed with exit code 128 in .*Check that git/)
      assert.deepStrictEqual((yield* contents(projectPath)).branches, ["main"])
    })
  )

  it.effect("stops a hook that hangs, leaves nothing, and frees the repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const checkouts = yield* SessionCheckouts
      const projectPath = yield* seedRepository
      const marker = `${yield* tempFolder}/started`
      yield* installHook(projectPath, `touch '${marker}'; exec sleep 600`)
      // As the session manager runs it.
      const creating = yield* checkouts
        .create({ sessionId: nextSessionId(), projectPath, type: "worktree" })
        .pipe(Effect.flip, Effect.uninterruptible, Effect.forkChild)
      yield* TestClock.withLive(waitForFile(marker))
      yield* fs.remove(`${projectPath}/.git/hooks/post-checkout`)
      yield* TestClock.adjust("60 seconds")
      const next = yield* createWorktree(projectPath).pipe(Effect.forkChild)
      yield* TestClock.adjust("59 seconds")
      assert.strictEqual(creating.pollUnsafe(), undefined)
      yield* TestClock.adjust("1 second")

      assertWorktreeError(yield* Fiber.join(creating), /more than 2 minutes.*post-checkout hook/)
      // The next one was waiting, and had a minute of its own left.
      const { checkout } = yield* Fiber.join(next)
      assert.deepStrictEqual(yield* contents(projectPath), {
        branches: [checkout.branch, "main"],
        worktrees: [projectPath, checkout.path]
      })
    })
  )

  it.effect("frees the repository even when the clean-up hangs", () =>
    Effect.gen(function* () {
      const projectPath = yield* seedRepository
      const marker = `${yield* tempFolder}/started`
      yield* installHook(projectPath, `touch '${marker}'; exec sleep 600`)
      const checkouts = yield* SessionCheckouts
      const sessionId = nextSessionId()
      const creating = yield* checkouts
        .create({ sessionId, projectPath, type: "worktree" })
        .pipe(Effect.flip, Effect.uninterruptible, Effect.forkChild)
      yield* TestClock.withLive(waitForFile(marker))
      hang.on = "worktree remove"
      const cleaningUp = yield* passLimit("30 seconds").pipe(Effect.forkChild)
      yield* TestClock.adjust("2 minutes")
      yield* Fiber.join(cleaningUp)
      hang.on = "nothing"
      assertWorktreeError(yield* Fiber.join(creating), /more than 2 minutes/)
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(`${projectPath}/.git/hooks/post-checkout`)
      yield* createWorktree(projectPath)
    })
  )
})

layer(TestCheckouts)("SessionCheckouts.remove", (it) => {
  it.effect("removes the worktree, and again when it is already gone", () =>
    Effect.gen(function* () {
      const checkouts = yield* SessionCheckouts
      const projectPath = yield* seedRepository
      const session = yield* createWorktree(projectPath)
      yield* checkouts.remove(session)
      yield* checkouts.remove(session)
      assert.deepStrictEqual(yield* contents(projectPath), {
        branches: ["main"],
        worktrees: [projectPath]
      })
    })
  )

  it.effect("refuses to lose work, and says how to keep it", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const checkouts = yield* SessionCheckouts
      const session = yield* createWorktree(yield* seedRepository)
      const { path } = session.checkout
      yield* writeFile(path, "work.md")
      const changed = yield* checkouts.remove(session).pipe(Effect.flip)
      assert.instanceOf(changed, WorktreeHasUncommittedChanges)
      assert.strictEqual(changed.path, path)

      yield* git.run(path, ["checkout", "--quiet", "--detach"])
      const commit = yield* commitFile(path, "work.md")
      const detached = yield* checkouts.remove(session).pipe(Effect.flip)
      assertWorktreeError(detached, new RegExp(`git branch <name> ${commit}`))
    })
  )

  it.effect("explains a worktree that the user locked", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const checkouts = yield* SessionCheckouts
      const session = yield* createWorktree(yield* seedRepository)
      yield* git.run(session.projectPath, ["worktree", "lock", session.checkout.path])
      const error = yield* checkouts.remove(session).pipe(Effect.flip)
      assertWorktreeError(error, /locked.*git worktree unlock/)
    })
  )

  it.effect("explains what to do when the project was moved, and works once it is back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const checkouts = yield* SessionCheckouts
      const session = yield* createWorktree(yield* seedRepository)
      const { projectPath, checkout } = session
      yield* fs.rename(projectPath, `${projectPath} moved`)
      const error = yield* checkouts.remove(session).pipe(Effect.flip)
      assertWorktreeError(error, /no longer at .*move it back/)
      assert.strictEqual(yield* fs.exists(checkout.path), true)

      yield* fs.rename(`${projectPath} moved`, projectPath)
      yield* checkouts.remove(session)
      assert.strictEqual(yield* fs.exists(checkout.path), false)
    })
  )

  it.effect("has nothing left to do when the project and the worktree are both deleted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const checkouts = yield* SessionCheckouts
      const session = yield* createWorktree(yield* seedRepository)
      yield* fs.remove(session.projectPath, { recursive: true })
      const error = yield* checkouts.remove(session).pipe(Effect.flip)
      assertWorktreeError(error, /delete that folder by hand/)
      yield* fs.remove(session.checkout.path, { recursive: true })
      yield* checkouts.remove(session)
    })
  )

  it.effect("works when the project was itself a worktree, and has been deleted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const checkouts = yield* SessionCheckouts
      const main = yield* seedRepository
      const projectPath = `${yield* tempFolder}/linked`
      yield* git.run(main, ["worktree", "add", "--quiet", "-b", "linked", projectPath])
      const session = yield* createWorktree(projectPath)
      yield* fs.remove(projectPath, { recursive: true })

      // Its work is still protected.
      yield* writeFile(session.checkout.path, "work.md")
      const error = yield* checkouts.remove(session).pipe(Effect.flip)
      assert.instanceOf(error, WorktreeHasUncommittedChanges)
      yield* fs.remove(`${session.checkout.path}/work.md`)

      yield* checkouts.remove(session)
      assert.strictEqual(yield* fs.exists(session.checkout.path), false)
      assert.deepStrictEqual((yield* contents(main)).branches, ["linked", "main"])
    })
  )

  it.effect("stops a git that hangs, and frees the repository", () =>
    Effect.gen(function* () {
      const checkouts = yield* SessionCheckouts
      const session = yield* createWorktree(yield* seedRepository)
      hang.on = "status"
      const removing = yield* checkouts
        .remove(session)
        .pipe(Effect.flip, Effect.uninterruptible, Effect.forkChild)
      yield* passLimit("2 minutes")
      hang.on = "nothing"
      assertWorktreeError(yield* Fiber.join(removing), /more than 2 minutes.*by hand/)
      yield* checkouts.remove(session)
    })
  )
})
