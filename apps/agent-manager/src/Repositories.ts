import { NotGitRepository } from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import { Git, GitCommandFailed, type GitError } from "./Git.ts"

/**
 * The path is in a git repository but has no files checked out: a bare
 * repository, or the inside of a `.git` folder. A session has nothing to work
 * in there.
 */
export class RepositoryHasNoWorkingTree extends Schema.TaggedError<
  RepositoryHasNoWorkingTree,
  { readonly brand: unique symbol }
>()("RepositoryHasNoWorkingTree", { path: Schema.String }) {
  override get message() {
    return `${this.path} is a bare git repository, or inside a .git folder. Use a folder where the repository is checked out.`
  }
}

export interface Repository {
  /** The top folder of the checkout, with symlinks resolved. */
  readonly path: string
  /**
   * The `.git` folder that holds the repository's branches and worktrees,
   * with symlinks resolved. Every worktree of a repository has the same one.
   */
  readonly commonDir: string
}

/** Removes the newline git ends its output with, and no other white space. */
const line = (output: string) => output.replace(/\n$/, "")

// Git's exit code is 128 for every fatal error, so its message has to tell
// these apart from the ones the user should read, such as "dubious ownership".
// `Git` fixes the language.
// "gitfile": a linked worktree whose repository was moved or deleted.
const notARepository =
  /not a git repository|gitfile does not point to a valid repository|cannot change to .*: (?:No such file or directory|Not a directory)/

/** Finds the git repository a path belongs to (decision 0010). */
export class Repositories extends Context.Service<
  Repositories,
  {
    /**
     * The repository checked out at `path`, which may be any folder inside
     * it, or a symlink to one.
     *
     * - A linked worktree is a checkout of its own: its path is returned, not
     *   the main worktree's, because its files and its HEAD differ.
     * - A submodule is a repository of its own, not part of the outer one.
     * - A repository with no commits yet is fine.
     * - A bare repository is refused. One of its linked worktrees is fine.
     *
     * A relative path means nothing to a service, so it is not a repository.
     */
    resolve(
      path: string
    ): Effect.Effect<Repository, NotGitRepository | RepositoryHasNoWorkingTree | GitError>
  }
>()("kunkodo/agent-manager/Repositories") {
  static readonly layerNoDeps = Layer.effect(
    Repositories,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const paths = yield* Path.Path

      const resolve = Effect.fn("Repositories.resolve")(function* (path: string) {
        if (!paths.isAbsolute(path)) return yield* new NotGitRepository({ path })
        const inWorkingTree = yield* git
          .run(path, ["rev-parse", "--is-inside-work-tree"])
          .pipe(
            Effect.catchTag("GitCommandFailed", (error) =>
              Effect.fail(
                notARepository.test(error.stderr) ? new NotGitRepository({ path }) : error
              )
            )
          )
        if (line(inWorkingTree) !== "true") return yield* new RepositoryHasNoWorkingTree({ path })
        // Git gives the folder's real path: symlinks resolved and, on a file
        // system that ignores case, in the case it was created with.
        const top = line(yield* git.run(path, ["rev-parse", "--show-toplevel"]))
        // Relative to the directory git ran in, unless it is elsewhere.
        const commonDir = line(yield* git.run(top, ["rev-parse", "--git-common-dir"]))
        return {
          path: top,
          commonDir: yield* fs
            .realPath(paths.resolve(top, commonDir))
            .pipe(
              Effect.mapError(
                ({ message }) =>
                  new GitCommandFailed({ operation: "rev-parse", exitCode: null, stderr: message })
              )
            )
        }
      })

      return Repositories.of({ resolve })
    })
  )

  static readonly layer = Repositories.layerNoDeps.pipe(Layer.provide(Git.layer))
}
