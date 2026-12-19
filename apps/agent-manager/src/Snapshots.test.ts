import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { Git } from "./Git.ts"
import { Snapshots } from "./Snapshots.ts"
import { commitFile, emptyRepository, seedRepository, testGit, writeFile } from "./test/TestGit.ts"

const TestSnapshots = Snapshots.layerNoDeps.pipe(Layer.provideMerge(testGit()))

/** What git says of the repository, which a snapshot must leave as it was. */
const stateOf = Effect.fn("stateOf")(function* (repository: string) {
  const git = yield* Git
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return {
    status: yield* git.run(repository, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    index: yield* fs.readFile(path.join(repository, ".git", "index")),
    refs: yield* git.run(repository, ["for-each-ref"]),
    stash: yield* git.run(repository, ["stash", "list"])
  }
})

layer(TestSnapshots, { timeout: 60_000 })("Snapshots", (it) => {
  it.effect("takes the folder as it is, untracked files too, and touches nothing of git's", () =>
    Effect.gen(function* () {
      const snapshots = yield* Snapshots
      const repository = yield* seedRepository
      yield* writeFile(repository, ".gitignore", "secret.txt\n")
      yield* commitFile(repository, "src/a.ts", "one\n")
      const start = yield* snapshots.take(repository)
      // Only what HEAD has, for a worktree just made from it.
      assert.strictEqual(yield* snapshots.take(repository, { committed: true }), start)

      yield* writeFile(repository, "src/a.ts", "two\n")
      yield* writeFile(repository, "src/new.ts", "new\n")
      yield* writeFile(repository, "secret.txt", "hidden\n")
      const git = yield* Git
      yield* git.run(repository, ["add", "src/a.ts"])
      const before = yield* stateOf(repository)
      const now = yield* snapshots.take(repository)
      assert.deepStrictEqual(yield* stateOf(repository), before)

      const diff = yield* snapshots.diff(repository, start, now)
      assert.include(diff, "src/a.ts")
      assert.include(diff, "-one")
      assert.include(diff, "+two")
      assert.include(diff, "src/new.ts")
      assert.notInclude(diff, "secret.txt")
      // The same folder, the same tree.
      assert.strictEqual(yield* snapshots.take(repository), now)
      assert.strictEqual(yield* snapshots.diff(repository, now, now), "")
    })
  )

  it.effect("takes a repository without a commit", () =>
    Effect.gen(function* () {
      const snapshots = yield* Snapshots
      const repository = yield* emptyRepository
      const start = yield* snapshots.take(repository, { committed: true })
      yield* writeFile(repository, "first.txt", "first\n")
      const diff = yield* snapshots.diff(repository, start, yield* snapshots.take(repository))
      assert.include(diff, "+first")
    })
  )
})
