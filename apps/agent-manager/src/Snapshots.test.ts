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
      assert.deepStrictEqual(yield* snapshots.take(repository, { committed: true }), start)

      yield* writeFile(repository, "src/a.ts", "two\n")
      yield* writeFile(repository, "src/new.ts", "new\n")
      yield* writeFile(repository, "secret.txt", "hidden\n")
      const git = yield* Git
      yield* git.run(repository, ["add", "src/a.ts"])
      const before = yield* stateOf(repository)
      const now = yield* snapshots.take(repository)
      assert.deepStrictEqual(yield* stateOf(repository), before)

      const { text: diff, dropped } = yield* snapshots.diff(
        repository,
        start.tree,
        now.tree,
        100_000
      )
      assert.strictEqual(dropped, 0)
      assert.include(diff, "src/a.ts")
      assert.include(diff, "-one")
      assert.include(diff, "+two")
      assert.include(diff, "src/new.ts")
      assert.notInclude(diff, "secret.txt")
      // The same folder, the same tree.
      assert.deepStrictEqual(yield* snapshots.take(repository), now)
      assert.deepStrictEqual(yield* snapshots.diff(repository, now.tree, now.tree, 100), {
        text: "",
        dropped: 0
      })
    })
  )

  it.effect("takes a repository without a commit", () =>
    Effect.gen(function* () {
      const snapshots = yield* Snapshots
      const repository = yield* emptyRepository
      const start = yield* snapshots.take(repository, { committed: true })
      yield* writeFile(repository, "first.txt", "first\n")
      const { text } = yield* snapshots.diff(
        repository,
        start.tree,
        (yield* snapshots.take(repository)).tree,
        1000
      )
      assert.include(text, "+first")
    })
  )

  it.effect(
    "describes renamed, binary and changed files and lists commits since the prior HEAD",
    () =>
      Effect.gen(function* () {
        const snapshots = yield* Snapshots
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Path.Path
        const repository = yield* seedRepository
        yield* writeFile(repository, "old name.txt", "same\n".repeat(25))
        yield* commitFile(repository, "café\tfile.txt", "before\n")
        const before = yield* snapshots.take(repository)
        yield* fs.rename(
          paths.join(repository, "old name.txt"),
          paths.join(repository, "new name.txt")
        )
        yield* fs.writeFile(paths.join(repository, "binary"), Uint8Array.of(0, 1, 2))
        yield* writeFile(repository, "café\tfile.txt", "after\n")
        const sha = yield* commitFile(repository, "new name.txt", "same\n".repeat(25))
        const after = yield* snapshots.take(repository)
        assert.strictEqual(after.head, sha)
        assert.notStrictEqual(before.head, after.head)
        assert.deepStrictEqual(yield* snapshots.commits(repository, before.head, after.head), {
          commits: [{ sha, subject: "Add new name.txt" }],
          cut: false
        })
        const evidence = yield* snapshots.evidenceDiff(repository, before.tree, after.tree)
        assert.isFalse(evidence.cut)
        assert.deepStrictEqual(evidence.files, [
          { path: "binary", status: "added", added: 0, removed: 0, binary: true, hunks: [] },
          {
            path: "café\tfile.txt",
            status: "modified",
            added: 1,
            removed: 1,
            hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]
          },
          {
            path: "new name.txt",
            previousPath: "old name.txt",
            status: "renamed",
            added: 0,
            removed: 0,
            hunks: []
          }
        ])
      })
  )

  it.effect("runs no hook and no filter of the repository's", () =>
    Effect.gen(function* () {
      const snapshots = yield* Snapshots
      const git = yield* Git
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repository = yield* seedRepository
      const ran = path.join(repository, "..", "ran")
      // A hook that git runs when an index changes, and a clean filter.
      for (const hook of ["post-index-change", "post-checkout"]) {
        const file = yield* writeFile(
          repository,
          `.git/hooks/${hook}`,
          `#!/bin/sh\necho ${hook} >> "${ran}"\n`
        )
        yield* fs.chmod(file, 0o755)
      }
      yield* git.run(repository, [
        "config",
        "filter.record.clean",
        `sh -c 'echo filter >> "${ran}"; cat'`
      ])
      yield* git.run(repository, ["config", "filter.record.required", "true"])
      yield* writeFile(repository, ".gitattributes", "*.txt filter=record\n")
      yield* writeFile(repository, "data.txt", "as it is\n")
      const tree = yield* snapshots.take(repository)
      assert.isFalse(yield* fs.exists(ran), "a hook or a filter ran")
      // The file goes in as it is in the folder.
      assert.strictEqual(
        yield* git.run(repository, ["cat-file", "-p", `${tree.tree}:data.txt`]),
        "as it is\n"
      )
    })
  )

  it.effect("keeps at most the length of diff it is asked for, and counts the rest", () =>
    Effect.gen(function* () {
      const snapshots = yield* Snapshots
      const repository = yield* seedRepository
      const start = yield* snapshots.take(repository)
      yield* writeFile(repository, "big.txt", "line of text\n".repeat(20_000))
      const now = yield* snapshots.take(repository)
      const whole = yield* snapshots.diff(
        repository,
        start.tree,
        now.tree,
        Number.POSITIVE_INFINITY
      )
      const cut = yield* snapshots.diff(repository, start.tree, now.tree, 1000)
      assert.strictEqual(cut.text.length, 1000)
      assert.strictEqual(cut.dropped, whole.text.length - 1000)
      assert.strictEqual(cut.text, whole.text.slice(0, 1000))
    })
  )
})
