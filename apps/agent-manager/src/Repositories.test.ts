import { assert, layer } from "@effect/vitest"
import { NotGitRepository } from "@kunkodo/protocol"
import { Effect, FileSystem, Path } from "effect"
import { Git, GitCommandFailed } from "./Git.ts"
import { Repositories, RepositoryHasNoWorkingTree } from "./Repositories.ts"
import {
  commitFile,
  emptyRepository,
  seedRepository,
  tempFolder,
  testGit,
  writeFile
} from "./test/TestGit.ts"

layer(testGit())("Repositories.resolve", (it) => {
  it.effect("finds no repository in a worktree whose repository was moved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const repositories = yield* Repositories
      const repository = yield* seedRepository
      const worktree = `${yield* tempFolder}/worktree`
      yield* git.run(repository, ["worktree", "add", "--quiet", "--detach", worktree])
      yield* fs.rename(repository, `${repository} moved`)
      const error = yield* repositories.resolve(worktree).pipe(Effect.flip)
      assert.instanceOf(error, NotGitRepository)
      assert.strictEqual(error.path, worktree)
    })
  )

  it.effect("gives one path for a repository, its subfolders and symlinks to them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repositories = yield* Repositories
      const repository = yield* seedRepository
      yield* writeFile(repository, "packages/ui/index.ts")
      const links = yield* tempFolder
      yield* fs.symlink(repository, path.join(links, "top"))
      yield* fs.symlink(path.join(repository, "packages"), path.join(links, "inside"))

      const expected = { path: repository, commonDir: path.join(repository, ".git") }
      for (const given of [
        repository,
        `${repository}/`,
        path.join(repository, "packages/ui"),
        path.join(links, "top"),
        path.join(links, "top/packages/ui"),
        path.join(links, "inside")
      ]) {
        assert.deepStrictEqual(yield* repositories.resolve(given), expected, given)
      }
    })
  )

  it.effect("accepts a repository with no commits", () =>
    Effect.gen(function* () {
      const repositories = yield* Repositories
      const repository = yield* emptyRepository
      assert.strictEqual((yield* repositories.resolve(repository)).path, repository)
    })
  )

  it.effect("gives a linked worktree its own path, and the same git folder", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const path = yield* Path.Path
      const repositories = yield* Repositories
      const repository = yield* seedRepository
      const linked = path.join(yield* tempFolder, "linked")
      yield* git.run(repository, ["worktree", "add", "--quiet", "-b", "other", linked])
      assert.deepStrictEqual(yield* repositories.resolve(linked), {
        path: linked,
        commonDir: path.join(repository, ".git")
      })
    })
  )

  it.effect("refuses a bare repository, and accepts a worktree of one", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const path = yield* Path.Path
      const repositories = yield* Repositories
      const folder = yield* tempFolder
      const bare = path.join(folder, "project.git")
      const linked = path.join(folder, "main")
      yield* git.run(folder, ["clone", "--quiet", "--bare", yield* seedRepository, bare])
      const error = yield* repositories.resolve(bare).pipe(Effect.flip)
      assert.instanceOf(error, RepositoryHasNoWorkingTree)
      assert.strictEqual(error.path, bare)

      yield* git.run(bare, ["worktree", "add", "--quiet", linked, "main"])
      assert.deepStrictEqual(yield* repositories.resolve(linked), { path: linked, commonDir: bare })
    })
  )

  it.effect("refuses the inside of a .git folder", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const repositories = yield* Repositories
      const inside = path.join(yield* seedRepository, ".git")
      const error = yield* repositories.resolve(inside).pipe(Effect.flip)
      assert.instanceOf(error, RepositoryHasNoWorkingTree)
    })
  )

  it.effect("treats a submodule as a repository of its own", () =>
    Effect.gen(function* () {
      const git = yield* Git
      const path = yield* Path.Path
      const repositories = yield* Repositories
      const outer = yield* seedRepository
      const inner = yield* seedRepository
      yield* git.run(outer, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "--quiet",
        "add",
        inner,
        "libs/inner"
      ])
      yield* commitFile(outer, "after.md")
      const submodule = path.join(outer, "libs/inner")
      assert.deepStrictEqual(yield* repositories.resolve(submodule), {
        path: submodule,
        commonDir: path.join(outer, ".git/modules/libs/inner")
      })
      assert.strictEqual((yield* repositories.resolve(path.join(outer, "libs"))).path, outer)
    })
  )

  it.effect("fails with NotGitRepository for anything else", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const repositories = yield* Repositories
      const folder = yield* tempFolder
      const file = yield* writeFile(folder, "file.txt")
      for (const given of [folder, file, path.join(folder, "missing"), ".", "src"]) {
        const error = yield* repositories.resolve(given).pipe(Effect.flip)
        assert.instanceOf(error, NotGitRepository, given)
        assert.strictEqual(error.path, given)
      }
    })
  )
})

// Git's own test suite uses this variable to stand in for another user.
layer(testGit({ GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }))(
  "Repositories.resolve, on another user's repository",
  (it) => {
    it.effect("passes on git's message, which says what to do", () =>
      Effect.gen(function* () {
        const repositories = yield* Repositories
        const error = yield* repositories.resolve(yield* emptyRepository).pipe(Effect.flip)
        assert.instanceOf(error, GitCommandFailed)
        assert.match(error.stderr, /dubious ownership[^]*safe\.directory/)
      })
    )
  }
)
