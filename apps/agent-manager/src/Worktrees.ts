import {
  type Checkout,
  NotGitRepository,
  SessionId,
  WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  type PlatformError,
  Schema,
  Semaphore
} from "effect"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { Git, type GitCommandFailed, type GitError } from "./Git.ts"
import { Repositories, type Repository, type RepositoryHasNoWorkingTree } from "./Repositories.ts"

/** There is no commit to start a worktree from. A shared checkout still works. */
export class RepositoryHasNoCommits extends Schema.TaggedError<
  RepositoryHasNoCommits,
  { readonly brand: unique symbol }
>()("RepositoryHasNoCommits", { path: Schema.String }) {
  override get message() {
    return `${this.path} has no commits yet, so a worktree cannot be made from it`
  }
}

/** Something of this session's is already there. Nothing was changed. */
export class WorktreeAlreadyExists extends Schema.TaggedError<
  WorktreeAlreadyExists,
  { readonly brand: unique symbol }
>()("WorktreeAlreadyExists", {
  sessionId: SessionId,
  path: Schema.String,
  branch: Schema.String
}) {
  override get message() {
    return `The worktree ${this.path} or its branch ${this.branch} already exists`
  }
}

/**
 * The worktree is on a commit that no branch or tag has, so removing the
 * worktree would lose it.
 */
export class WorktreeHasDetachedCommits extends Schema.TaggedError<
  WorktreeHasDetachedCommits,
  { readonly brand: unique symbol }
>()("WorktreeHasDetachedCommits", {
  sessionId: SessionId,
  path: Schema.String,
  commit: Schema.String
}) {
  override get message() {
    return `The worktree ${this.path} is on commit ${this.commit}, which is on no branch. Keep it with: git branch <name> ${this.commit}`
  }
}

/**
 * Submodules were cloned into the worktree. Their repositories are removed
 * with it, and may hold commits that are nowhere else.
 */
export class WorktreeHasSubmodules extends Schema.TaggedError<
  WorktreeHasSubmodules,
  { readonly brand: unique symbol }
>()("WorktreeHasSubmodules", { sessionId: SessionId, path: Schema.String }) {
  override get message() {
    return `The worktree ${this.path} has submodules with repositories of their own. Once nothing in them is needed, remove it with: git worktree remove --force '${this.path}'`
  }
}

/** The folder is there, but git no longer knows it, so nothing can be checked. */
export class WorktreeNotLinked extends Schema.TaggedError<
  WorktreeNotLinked,
  { readonly brand: unique symbol }
>()("WorktreeNotLinked", { sessionId: SessionId, path: Schema.String }) {
  override get message() {
    return `${this.path} is no longer a worktree of its repository. Delete the folder by hand if nothing in it is needed.`
  }
}

/** The worktree's folder could not be read or created. */
export class WorktreeFolderError extends Schema.TaggedError<
  WorktreeFolderError,
  { readonly brand: unique symbol }
>()("WorktreeFolderError", { message: Schema.String }) {}

export type WorktreeCheckout = Extract<Checkout, { readonly type: "worktree" }>

/** A checkout ready for a session, whichever kind it is. */
export interface CreatedCheckout {
  /** Goes into the session's record. Its `path` is the session's folder. */
  readonly checkout: Checkout
  /**
   * What the repository's `post-checkout` hook wrote when it failed. The
   * worktree is complete without it, but whatever the hook sets up may not be.
   */
  readonly hookFailure: string | undefined
  /**
   * Undoes `create`, for a session that never started: deletes the worktree
   * whatever is in it, and the branch unless it has moved. Does nothing for a
   * shared checkout. Anything it cannot delete is logged.
   */
  readonly discard: Effect.Effect<void>
}

export interface RemovedWorktree {
  /**
   * What became of the session's branch. `kept` when it holds commits that no
   * other branch or tag has, or is checked out somewhere; `missing` when it
   * was already gone, for instance because it was renamed.
   */
  readonly branch: "deleted" | "kept" | "missing"
}

/** One entry of `git worktree list --porcelain`. */
interface Entry {
  readonly path: string
  /** All zeros when the worktree's branch has no commits. */
  readonly head: string | undefined
}

const parseEntries = (output: string): ReadonlyArray<Entry> =>
  output.split("\n\n").flatMap((block) => {
    const lines = block.split("\n")
    const value = (key: string) =>
      lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1)
    const path = value("worktree")
    return path === undefined ? [] : [{ path, head: value("HEAD") }]
  })

const folderError = ({ message }: PlatformError.PlatformError) =>
  new WorktreeFolderError({ message })

/**
 * Sessions' checkouts (decisions 0001 and 0010). By default a session gets
 * its own git worktree, `<data directory>/worktrees/<session id>`, on the new
 * branch `kunkodo/<session id>`. A session on the shared checkout works in the
 * project's own folder.
 *
 * Nothing here deletes work without saying so: `remove` refuses while the
 * worktree holds anything that is not committed and on a branch, and keeps the
 * session's branch while it has commits of its own. Files that the repository
 * ignores are deleted with the worktree.
 *
 * Calls that change one repository run one at a time, for two reasons. Git
 * does not fully protect parallel `git worktree` commands from each other: one
 * fails now and then because it reads another's half-made files. And whether a
 * branch's commits are also elsewhere must not change before it is deleted.
 */
export class Worktrees extends Context.Service<
  Worktrees,
  {
    /**
     * Makes a session's checkout. A worktree starts from the commit the
     * project's checkout is on; uncommitted changes there are not copied.
     *
     * If it fails or is interrupted, it leaves nothing behind. Once it has
     * succeeded, the caller owns the checkout, and must run `discard` if the
     * session does not come to exist after all.
     *
     * `projectPath` is the project's registered path. It must still be the
     * top of a repository's checkout.
     */
    create(options: {
      readonly sessionId: SessionId
      readonly projectPath: string
      /** The default is a worktree. */
      readonly type?: Checkout["type"] | undefined
    }): Effect.Effect<
      CreatedCheckout,
      | NotGitRepository
      | RepositoryHasNoWorkingTree
      | RepositoryHasNoCommits
      | WorktreeAlreadyExists
      | WorktreeFolderError
      | GitError
    >
    /**
     * Removes a session's worktree, which the session must no longer be
     * using. Can be repeated: what is already gone, such as a folder deleted
     * by hand, is not an error.
     *
     * Fails with `NotGitRepository` when the project's checkout is gone and
     * the worktree does not lead to its repository either.
     */
    remove(options: {
      readonly sessionId: SessionId
      readonly projectPath: string
      readonly checkout: WorktreeCheckout
    }): Effect.Effect<
      RemovedWorktree,
      | NotGitRepository
      | RepositoryHasNoWorkingTree
      | WorktreeHasUncommittedChanges
      | WorktreeHasDetachedCommits
      | WorktreeHasSubmodules
      | WorktreeNotLinked
      | WorktreeFolderError
      | GitError
    >
  }
>()("kunkodo/agent-manager/Worktrees") {
  static readonly layerNoDeps = Layer.effect(
    Worktrees,
    Effect.gen(function* () {
      const config = yield* AgentManagerConfig
      const fs = yield* FileSystem.FileSystem
      const git = yield* Git
      const paths = yield* Path.Path
      const repositories = yield* Repositories

      // One lock per repository, kept for the life of the service: there are
      // only as many as there are projects.
      const locks = new Map<string, Semaphore.Semaphore>()
      const exclusively =
        (repository: Repository) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.suspend(() => {
            const lock = locks.get(repository.commonDir) ?? Semaphore.makeUnsafe(1)
            locks.set(repository.commonDir, lock)
            return lock.withPermit(effect)
          })

      const resolveProject = Effect.fnUntraced(function* (projectPath: string) {
        const repository = yield* repositories.resolve(projectPath)
        // Git looks in the parent folders too. If the project's own repository
        // is gone, that can find another one around it.
        if (repository.path !== projectPath) {
          return yield* new NotGitRepository({ path: projectPath })
        }
        return repository
      })

      /**
       * The repository to remove a worktree from. It can outlive the project's
       * own checkout, when that is a linked worktree or a submodule. The
       * session's worktree then still leads to it.
       */
      const resolveForRemoval = (projectPath: string, path: string) =>
        resolveProject(projectPath).pipe(
          Effect.catchTag("NotGitRepository", (gone) =>
            repositories.resolve(path).pipe(
              Effect.catchTag("NotGitRepository", () => Effect.fail(gone)),
              Effect.flatMap((worktree) =>
                worktree.path === path
                  ? Effect.succeed<Repository>({
                      // Not the worktree: git runs here after it is deleted.
                      path: worktree.commonDir,
                      commonDir: worktree.commonDir
                    })
                  : Effect.fail(gone)
              )
            )
          )
        )

      const exists = (path: string) => fs.exists(path).pipe(Effect.mapError(folderError))

      const findEntry = (repository: Repository, path: string) =>
        git
          .run(repository.path, ["worktree", "list", "--porcelain"])
          .pipe(Effect.map((output) => parseEntries(output).find((entry) => entry.path === path)))

      /** A branch's commit, and the worktree it is checked out in, if any. */
      const findBranch = Effect.fnUntraced(function* (repository: Repository, branch: string) {
        const output = yield* git.run(repository.path, [
          "for-each-ref",
          "--format=%(objectname) %(worktreepath)",
          `refs/heads/${branch}`
        ])
        const [, commit, worktree] = /^(\S+) (.*)\n$/s.exec(output) ?? []
        return commit === undefined ? undefined : { commit, checkedOut: worktree !== "" }
      })

      /** Deletes the branch only if it is still on `commit`. */
      const deleteBranch = (repository: Repository, branch: string, commit: string) =>
        git.run(repository.path, ["update-ref", "-d", `refs/heads/${branch}`, commit])

      /** Whether `commit` is on no branch, remote branch or tag but `except`. */
      const isOnlyHere = (repository: Repository, commit: string, except?: string) =>
        git
          .run(repository.path, [
            "rev-list",
            "--max-count=1",
            commit,
            "--not",
            ...(except === undefined ? [] : [`--exclude=${except}`]),
            "--branches",
            "--tags",
            "--remotes"
          ])
          .pipe(Effect.map((output) => output !== ""))

      const headCommit = (repository: Repository) =>
        git.run(repository.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).pipe(
          Effect.map((output) => output.trim()),
          // With `--quiet`, 1 means that HEAD names no commit.
          Effect.catchTag("GitCommandFailed", (error) =>
            Effect.fail(
              error.exitCode === 1 ? new RepositoryHasNoCommits({ path: repository.path }) : error
            )
          )
        )

      /**
       * Deletes whatever there is of a worktree that `create` made, however
       * far it got. Each step runs even if the one before it failed or hung:
       * this cannot be interrupted, and it holds the repository's lock.
       */
      const undoCreate = Effect.fn("Worktrees.undoCreate")(function* (
        repository: Repository,
        { path, branch, commit }: { path: string; branch: string; commit: string }
      ) {
        const logged = <A, E>(step: Effect.Effect<A, E>) =>
          step.pipe(
            Effect.timeout("30 seconds"),
            Effect.catch((error) => Effect.logWarning(`Could not clean up ${path}`, error)),
            Effect.asVoid
          )
        yield* logged(
          Effect.gen(function* () {
            if ((yield* findEntry(repository, path)) === undefined) return
            // Twice, to also remove a worktree that git was still making and
            // so has locked.
            yield* git.run(repository.path, ["worktree", "remove", "--force", "--force", path])
          })
        )
        yield* logged(fs.remove(path, { recursive: true, force: true }))
        yield* logged(
          Effect.gen(function* () {
            if ((yield* findBranch(repository, branch)) === undefined) return
            yield* deleteBranch(repository, branch, commit)
          })
        )
      })

      /**
       * Git exits with the `post-checkout` hook's exit code, after the
       * worktree is complete. When git itself fails, it removes the worktree
       * before it exits.
       */
      const failedInHook = (error: GitCommandFailed, path: string) =>
        error.exitCode === null
          ? Effect.succeed(false)
          : repositories.resolve(path).pipe(
              Effect.map((worktree) => worktree.path === path),
              // Not a checkout, so the failure to report is git's own.
              Effect.orElseSucceed(() => false)
            )

      const createWorktree = Effect.fnUntraced(function* (
        repository: Repository,
        sessionId: SessionId
      ) {
        const commit = yield* headCommit(repository)
        const folder = paths.join(config.dataDir, "worktrees")
        yield* fs.makeDirectory(folder, { recursive: true }).pipe(Effect.mapError(folderError))
        // Git lists worktrees by their real path.
        const path = paths.join(
          yield* fs.realPath(folder).pipe(Effect.mapError(folderError)),
          sessionId
        )
        const branch = `kunkodo/${sessionId}`

        // Checked first, because undoing a failed `git worktree add` would
        // delete a worktree that was there before it.
        if (
          (yield* exists(path)) ||
          (yield* findEntry(repository, path)) !== undefined ||
          (yield* findBranch(repository, branch)) !== undefined
        ) {
          return yield* new WorktreeAlreadyExists({ sessionId, path, branch })
        }

        const undo = undoCreate(repository, { path, branch, commit })
        // `--no-track`: the user's config can make a new branch track the one
        // it starts from.
        const hookFailure = yield* git
          .run(repository.path, [
            "worktree",
            "add",
            "--quiet",
            "--no-track",
            "-b",
            branch,
            path,
            commit
          ])
          .pipe(
            Effect.as(undefined),
            Effect.catchTag("GitCommandFailed", (error) =>
              Effect.gen(function* () {
                if (!(yield* failedInHook(error, path))) return yield* error
                yield* Effect.logWarning("A post-checkout hook failed in a new worktree", error)
                return error.stderr
              })
            ),
            Effect.onError(() => undo)
          )

        const created: CreatedCheckout = {
          checkout: { type: "worktree", path, branch, removed: false },
          hookFailure,
          discard: undo.pipe(exclusively(repository))
        }
        return created
      })

      const create = Effect.fn("Worktrees.create")(function* (options: {
        readonly sessionId: SessionId
        readonly projectPath: string
        readonly type?: Checkout["type"] | undefined
      }) {
        const repository = yield* resolveProject(options.projectPath)
        if (options.type === "shared") {
          const shared: CreatedCheckout = {
            checkout: { type: "shared", path: repository.path },
            hookFailure: undefined,
            discard: Effect.void
          }
          return shared
        }
        return yield* createWorktree(repository, options.sessionId).pipe(exclusively(repository))
      })

      /** Fails if removing the worktree would lose work. */
      const checkRemovable = Effect.fnUntraced(function* (
        repository: Repository,
        sessionId: SessionId,
        { path, head }: Entry,
        folderExists: boolean
      ) {
        if (folderExists) {
          const changes = yield* git.run(path, [
            "status",
            "--porcelain",
            "--untracked-files=normal",
            "--ignore-submodules=none"
          ])
          if (changes !== "") return yield* new WorktreeHasUncommittedChanges({ sessionId, path })
        }
        if (head !== undefined && !/^0+$/.test(head) && (yield* isOnlyHere(repository, head))) {
          return yield* new WorktreeHasDetachedCommits({ sessionId, path, commit: head })
        }
        // Git names a worktree's own folder after the last part of its path.
        const modules = paths.join(
          repository.commonDir,
          "worktrees",
          paths.basename(path),
          "modules"
        )
        if (yield* exists(modules)) return yield* new WorktreeHasSubmodules({ sessionId, path })
      })

      const removeBranch = Effect.fnUntraced(function* (repository: Repository, branch: string) {
        const found = yield* findBranch(repository, branch)
        if (found === undefined) return "missing"
        if (found.checkedOut || (yield* isOnlyHere(repository, found.commit, branch))) return "kept"
        yield* deleteBranch(repository, branch, found.commit)
        return "deleted"
      })

      const remove = Effect.fn("Worktrees.remove")(function* ({
        sessionId,
        projectPath,
        checkout: { path, branch }
      }: {
        readonly sessionId: SessionId
        readonly projectPath: string
        readonly checkout: WorktreeCheckout
      }) {
        const repository = yield* resolveForRemoval(projectPath, path)
        return yield* Effect.gen(function* () {
          const folderExists = yield* exists(path)
          const entry = yield* findEntry(repository, path)
          if (entry !== undefined) {
            yield* checkRemovable(repository, sessionId, entry, folderExists)
            // `--force` because git otherwise refuses every worktree of a
            // repository that has submodules. The checks are done above. Never
            // `git worktree prune`: it would also drop the user's own
            // worktrees whose folders are away, on an unmounted disk say.
            yield* git.run(repository.path, ["worktree", "remove", "--force", path])
          } else if (folderExists) {
            return yield* new WorktreeNotLinked({ sessionId, path })
          }
          const removed: RemovedWorktree = { branch: yield* removeBranch(repository, branch) }
          return removed
        }).pipe(exclusively(repository))
      })

      return Worktrees.of({ create, remove })
    })
  )

  static readonly layer = Worktrees.layerNoDeps.pipe(
    Layer.provide(Repositories.layer),
    Layer.provide(Git.layer)
  )
}
