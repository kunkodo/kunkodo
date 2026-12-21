import { Context, Effect, FileSystem, Layer, Path, type PlatformError, Schema } from "effect"
import { Git, type GitError } from "./Git.ts"

// Snapshots of a session's folder, for the checker's diff (decision-review
// 0011, 0025). A snapshot is a tree object in the repository's own object
// database, written through an index of its own in a temporary folder: the
// engineer's index, branches, stash and working files are never touched. No
// hook of the repository's runs, and no filter: a file under a clean filter,
// such as Git LFS's, goes into the tree as it is in the folder. Git keeps the
// tree as long as it keeps loose objects that nothing refers to (two weeks by
// default), so a diff against an older one can be unavailable.

/** A temporary folder for the index could not be made. */
export class SnapshotFolderError extends Schema.TaggedError<
  SnapshotFolderError,
  { readonly brand: unique symbol }
>()("SnapshotFolderError", { message: Schema.String }) {}

export type SnapshotError = GitError | SnapshotFolderError

/** Git's empty tree, for a repository without a commit. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const folderError = ({ message }: PlatformError.PlatformError) =>
  new SnapshotFolderError({ message })

export class Snapshots extends Context.Service<
  Snapshots,
  {
    /**
     * The folder as it is now, files that git ignores left out, as a tree.
     * With `committed`, only what HEAD has: for a worktree just made from it,
     * which holds nothing else, without reading every file.
     */
    take(
      folder: string,
      options?: { readonly committed?: boolean }
    ): Effect.Effect<string, SnapshotError>
    /**
     * What changed from one tree to the other, as a patch after a summary of
     * the files: at most `limit` characters, and how many more there were.
     */
    diff(
      folder: string,
      from: string,
      to: string,
      limit: number
    ): Effect.Effect<{ readonly text: string; readonly dropped: number }, GitError>
  }
>()("kunkodo/agent-manager/Snapshots") {
  /** Needs `Git` and the platform's file system. */
  static readonly layerNoDeps = Layer.effect(
    Snapshots,
    Effect.gen(function* () {
      const git = yield* Git
      const fs = yield* FileSystem.FileSystem
      const paths = yield* Path.Path

      const take = Effect.fn("Snapshots.take")(function* (
        folder: string,
        options?: { readonly committed?: boolean }
      ) {
        const temporary = yield* fs.makeTempDirectoryScoped().pipe(Effect.mapError(folderError))
        // A folder for hooks that stays empty: no hook of the repository's runs.
        const hooks = paths.join(temporary, "hooks")
        yield* fs.makeDirectory(hooks).pipe(Effect.mapError(folderError))
        const quiet = { config: { "core.hooksPath": hooks } }
        const head = yield* git
          .run(folder, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], quiet)
          .pipe(
            Effect.map((line) => line.trim()),
            // With `--quiet`, 1 means a branch without commits.
            Effect.catchTag("GitCommandFailed", (error) =>
              error.exitCode === 1 ? Effect.succeed(emptyTree) : Effect.fail(error)
            )
          )
        if (options?.committed === true) return head
        // Every filter that the repository's config names, turned off: with
        // no command, git takes the file as it is in the folder.
        const filters = yield* git
          .run(
            folder,
            ["config", "--name-only", "--get-regexp", "^filter\\..+\\.(clean|process)$"],
            quiet
          )
          .pipe(
            // 1: there is none.
            Effect.catchTag("GitCommandFailed", (error) =>
              error.exitCode === 1 ? Effect.succeed("") : Effect.fail(error)
            )
          )
        const config: Record<string, string> = { ...quiet.config }
        for (const name of filters.split("\n")) {
          const driver = /^filter\.(.+)\.(?:clean|process)$/.exec(name.trim())?.[1]
          if (driver === undefined) continue
          config[`filter.${driver}.clean`] = ""
          config[`filter.${driver}.process`] = ""
          config[`filter.${driver}.required`] = "false"
        }
        const own = { indexFile: paths.join(temporary, "index"), config }
        yield* git.run(folder, ["read-tree", head], own)
        // Every file, as `git add` sees it: what the repository ignores is
        // left out, and nothing is committed.
        yield* git.run(folder, ["add", "--all"], own)
        return (yield* git.run(folder, ["write-tree"], own)).trim()
      }, Effect.scoped)

      const diff = Effect.fn("Snapshots.diff")(function* (
        folder: string,
        from: string,
        to: string,
        limit: number
      ) {
        const { output, dropped } = yield* git.runLimited(
          folder,
          [
            "diff-tree",
            "-r",
            "--patch-with-stat",
            "--find-renames",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            from,
            to
          ],
          limit
        )
        return { text: output, dropped }
      })

      return Snapshots.of({ take, diff })
    })
  )
}
