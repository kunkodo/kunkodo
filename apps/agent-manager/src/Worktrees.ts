import {
  type KnownCheckout,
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
import { Git, type GitError } from "./Git.ts"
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
 * There is something inside the worktree that its own repository does not keep:
 * a submodule, another repository, or files in a submodule's empty folder.
 */
export class WorktreeHasSubmodules extends Schema.TaggedError<
  WorktreeHasSubmodules,
  { readonly brand: unique symbol }
>()("WorktreeHasSubmodules", {
  sessionId: SessionId,
  path: Schema.String,
  /** The folder it is in. */
  nested: Schema.String
}) {
  override get message() {
    return `The worktree ${this.path} has a submodule or another git repository in ${this.nested}. What is in there goes with the worktree, and may be nowhere else. Once nothing in it is needed, remove the worktree with: git worktree remove --force '${this.path}'`
  }
}

/**
 * A `post-checkout` hook moved or replaced the new worktree, or took it off the
 * session's branch. Nothing was deleted: what the hook made may be work.
 */
export class WorktreeChangedByHook extends Schema.TaggedError<
  WorktreeChangedByHook,
  { readonly brand: unique symbol }
>()("WorktreeChangedByHook", { path: Schema.String, branch: Schema.String }) {
  override get message() {
    return `The repository's post-checkout hook changed the new worktree: ${this.path} is no longer what git made there, on the branch ${this.branch}. Everything was left as it is, and "git worktree list" shows it. Change the hook, or start the session on the shared checkout.`
  }
}

/**
 * What is at the worktree's path is not known to be this session's worktree,
 * so it was left alone.
 */
export class WorktreeNotLinked extends Schema.TaggedError<
  WorktreeNotLinked,
  { readonly brand: unique symbol }
>()("WorktreeNotLinked", {
  sessionId: SessionId,
  path: Schema.String,
  message: Schema.String
}) {}

/** Removing the worktree would lose work that `git status` does not show. */
export class WorktreeHasHiddenWork extends Schema.TaggedError<
  WorktreeHasHiddenWork,
  { readonly brand: unique symbol }
>()("WorktreeHasHiddenWork", {
  sessionId: SessionId,
  path: Schema.String,
  /** A sentence that says what would be lost and what to do about it. */
  reason: Schema.String
}) {
  override get message() {
    return `Removing the worktree ${this.path} could lose work. ${this.reason}`
  }
}

/** The worktree's folder could not be read or created. */
export class WorktreeFolderError extends Schema.TaggedError<
  WorktreeFolderError,
  { readonly brand: unique symbol }
>()("WorktreeFolderError", { message: Schema.String }) {}

export type WorktreeCheckout = Extract<KnownCheckout, { readonly type: "worktree" }>

/** A checkout ready for a session, whichever kind it is. */
export interface CreatedCheckout {
  /** Goes into the session's record. Its `path` is the session's folder. */
  readonly checkout: KnownCheckout
  /**
   * What the repository's `post-checkout` hook wrote when it failed. The
   * worktree is complete without it, but whatever the hook sets up may not be.
   */
  readonly hookFailure: string | undefined
  /**
   * Undoes `create`, for a session that never started. It removes the worktree
   * as `remove` does, so one that a hook left files in stays, and the log says
   * where. Does nothing for a shared checkout.
   */
  readonly discard: Effect.Effect<void>
}

export interface RemovedWorktree {
  /**
   * What became of the session's branch. `kept` when no other branch or tag
   * has its commits, when a checkout uses it, or when anything about it is
   * unexpected; `missing` when it was already gone, for instance because it
   * was renamed.
   */
  readonly branch: "deleted" | "kept" | "missing"
}

/** Removes the newline that ends git's output, and no other white space. */
const line = (output: string) => output.replace(/\n$/, "")

/** The parts of output that git was asked to delimit with NUL. */
const records = (output: string) => output.split("\0").filter((record) => record !== "")

/**
 * The file that marks a worktree as a session's, in the folder that git keeps
 * for that worktree inside the repository. It holds the session's id.
 */
const markName = "kunkodo-session"

/** Some file systems ignore case, and git tracks neither name. */
const isGit = (name: string) => name.toLowerCase() === ".git"

/** Operations that git keeps in a ref of the worktree's own while they last. */
const operationRefs = [
  ["MERGE_AUTOSTASH", "merge, with changes that git has set aside,"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"]
] as const

/** What git has in its own folder for a worktree while an operation lasts. */
const operationFiles = [
  ...operationRefs,
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase or git am"],
  ["sequencer", "cherry-pick or revert"],
  ["BISECT_LOG", "bisect"]
] as const

/** Where a session's worktree is and what its branch is called. */
interface Place {
  readonly sessionId: SessionId
  readonly path: string
  readonly branch: string
}

/** A worktree that is known to be the session's. */
interface Worktree {
  /** The folder that git keeps for this worktree inside the repository. */
  readonly adminFolder: string
  readonly folderExists: boolean
}

/** Runs git for a worktree whose folder may be gone. */
type InWorktree = (args: ReadonlyArray<string>) => Effect.Effect<string, GitError>

const folderError = ({ message }: PlatformError.PlatformError) =>
  new WorktreeFolderError({ message })

/** Nothing when there is no such file. */
const orMissing = <A>(read: Effect.Effect<A, PlatformError.PlatformError>) =>
  read.pipe(
    Effect.catchTag("PlatformError", (error) =>
      error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(folderError(error))
    )
  )

/**
 * A step of undoing `create`. The next one runs even if it failed or
 * hung: this cannot be interrupted, and it holds the repository's lock.
 */
const logged =
  (problem: string) =>
  <A, E>(step: Effect.Effect<A, E>) =>
    step.pipe(
      Effect.timeout("30 seconds"),
      Effect.catch((error) => Effect.logWarning(problem, error)),
      Effect.asVoid
    )

/**
 * Sessions' checkouts (decisions 0001 and 0010). By default a session gets
 * its own git worktree, `<data directory>/worktrees/<session id>`, on the new
 * branch `kunkodo/<session id>`. A session on the shared checkout works in the
 * project's own folder.
 *
 * A worktree or branch left behind is a nuisance; a deleted one is lost work.
 * So only what is provably the session's is touched, git removes it and is
 * never forced to, and whatever is in doubt stays, with the reason. Files that
 * the repository ignores are deleted with the worktree.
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
     * If it fails or is interrupted, it leaves nothing behind, except what
     * `discard` would leave. Once it has succeeded, the caller owns the
     * checkout, and must run `discard` if the session does not come to exist
     * after all.
     *
     * Fails with `WorktreeChangedByHook`, and leaves everything, when a hook
     * moved or replaced the worktree or took it off the session's branch.
     *
     * `projectPath` is the project's registered path. It must still be the
     * top of a repository's checkout.
     */
    create(options: {
      readonly sessionId: SessionId
      readonly projectPath: string
      /** The default is a worktree. */
      readonly type?: KnownCheckout["type"] | undefined
    }): Effect.Effect<
      CreatedCheckout,
      | NotGitRepository
      | RepositoryHasNoWorkingTree
      | RepositoryHasNoCommits
      | WorktreeAlreadyExists
      | WorktreeChangedByHook
      | WorktreeFolderError
      | GitError
    >
    /**
     * Removes a session's worktree, which the session must no longer be
     * using. Can be repeated: what is already gone, such as a folder deleted
     * by hand, is not an error.
     *
     * The session id says which worktree and branch those are. A `checkout`
     * that disagrees is refused.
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
      | WorktreeHasHiddenWork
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

      /** The real path of something that may be gone, and its folders too. */
      const realPath = (path: string): Effect.Effect<string, WorktreeFolderError> =>
        orMissing(fs.realPath(path)).pipe(
          Effect.flatMap((real) =>
            real !== undefined || paths.dirname(path) === path
              ? Effect.succeed(real ?? path)
              : realPath(paths.dirname(path)).pipe(
                  Effect.map((folder) => paths.join(folder, paths.basename(path)))
                )
          )
        )

      const worktreesFolder = paths.join(config.dataDir, "worktrees")

      /** Where a session's worktree is, and its branch. Nothing else decides it. */
      const placeOf = (sessionId: SessionId) =>
        // Git gives worktrees by their real path.
        realPath(worktreesFolder).pipe(
          Effect.map((folder): Place => ({
            sessionId,
            path: paths.join(folder, sessionId),
            branch: `kunkodo/${sessionId}`
          }))
        )

      /** Git's own folders for the worktrees of a repository. */
      const adminFolders = Effect.fnUntraced(function* (repository: Repository) {
        const folder = paths.join(repository.commonDir, "worktrees")
        const names = yield* orMissing(fs.readDirectory(folder))
        return (names ?? []).map((name) => paths.join(folder, name))
      })

      /** The folder that git's own folder for a worktree says the worktree is in. */
      const pointsTo = (adminFolder: string) =>
        orMissing(fs.readFileString(paths.join(adminFolder, "gitdir"))).pipe(
          Effect.map((file) =>
            file === undefined ? undefined : paths.dirname(paths.resolve(adminFolder, line(file)))
          )
        )

      /** Git's own folder for the worktree at `path`, if it is one of `repository`. */
      const adminFolderAt = Effect.fnUntraced(function* (repository: Repository, path: string) {
        const worktree = yield* repositories.resolve(path).pipe(
          Effect.catchTags({
            NotGitRepository: () => Effect.undefined,
            RepositoryHasNoWorkingTree: () => Effect.undefined
          })
        )
        if (worktree?.path !== path || worktree.commonDir !== repository.commonDir) return undefined
        const adminFolder = line(yield* git.run(path, ["rev-parse", "--absolute-git-dir"]))
        return (yield* pointsTo(adminFolder)) === path ? adminFolder : undefined
      })

      /**
       * Finds the session's worktree by its mark. Nothing if it is gone. Fails
       * if the mark and the place do not agree, in either direction.
       */
      const findWorktree = Effect.fnUntraced(function* (
        repository: Repository,
        { sessionId, path }: Place
      ) {
        const notLinked = (message: string) =>
          Effect.fail(new WorktreeNotLinked({ sessionId, path, message }))
        const unknown = notLinked(
          `${path} is not, or is no longer, this session's worktree, so it was left alone. If nothing in it is needed, delete the folder by hand.`
        )

        let adminFolder: string | undefined
        for (const candidate of yield* adminFolders(repository)) {
          const mark = yield* orMissing(fs.readFileString(paths.join(candidate, markName)))
          if (mark === sessionId) adminFolder = candidate
        }

        const folderExists = yield* exists(path)
        if (adminFolder === undefined) return folderExists ? yield* unknown : undefined
        const actual = yield* pointsTo(adminFolder)
        if (actual === undefined) return yield* unknown
        if (actual !== path) {
          return yield* notLinked(
            `The session's worktree was moved to ${actual}, so it was left alone. To remove it, move it back with: git worktree move '${actual}' '${path}'`
          )
        }
        if (folderExists && (yield* adminFolderAt(repository, path)) !== adminFolder) {
          return yield* unknown
        }
        const worktree: Worktree = { adminFolder, folderExists }
        return worktree
      })

      /** Whether a branch other than `except`, a remote branch or a tag has `commit`. */
      const isHeld = (repository: Repository, commit: string, except?: string) =>
        git
          .run(repository.path, [
            "for-each-ref",
            "--contains",
            commit,
            "--format=%(refname)%00%(symref)",
            "refs/heads",
            "refs/remotes",
            "refs/tags"
          ])
          .pipe(
            Effect.map((output) =>
              output.split("\n").some((ref) => {
                const [name, symbolic] = ref.split("\0")
                // A symbolic ref holds nothing: it stands for another one,
                // which may be `except`.
                return name !== "" && symbolic === "" && name !== `refs/heads/${except}`
              })
            )
          )

      const findBranch = Effect.fnUntraced(function* (repository: Repository, branch: string) {
        const output = yield* git.run(repository.path, [
          "for-each-ref",
          "--format=%(refname)%00%(objectname)%00%(symref)",
          `refs/heads/${branch}`
        ])
        // The pattern also matches `<branch>/<anything>`.
        const [name, commit, symbolic] = line(output).split("\0")
        return name === `refs/heads/${branch}` && commit !== undefined
          ? { commit, isSymbolic: symbolic !== "" }
          : undefined
      })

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

      /** Why the worktree cannot go yet, if an operation in it is unfinished. */
      const findOperation = Effect.fnUntraced(function* (
        repository: Repository,
        inWorktree: InWorktree,
        { adminFolder }: Worktree
      ) {
        for (const [name, operation] of operationFiles) {
          if (yield* exists(paths.join(adminFolder, name))) return operation
        }
        // A repository can keep its refs in tables instead of files. Git then
        // looks the exact name up, never a tag or a branch with that name.
        if (!(yield* exists(paths.join(repository.commonDir, "reftable")))) return undefined
        for (const [name, operation] of operationRefs) {
          const found = yield* inWorktree(["show-ref", "--verify", "--quiet", name]).pipe(
            Effect.as(true),
            Effect.catchTag("GitCommandFailed", (error) =>
              error.exitCode === 1 ? Effect.succeed(false) : Effect.fail(error)
            )
          )
          if (found) return operation
        }
        return undefined
      })

      /**
       * A folder in the worktree that has what its repository does not keep:
       * one that is a repository itself, or one for a submodule with anything
       * in it. `git status` can call both clean, so this looks at the folders.
       * It passes over those in `ignored`, which end in a slash, as git has
       * them.
       */
      const findNested = Effect.fnUntraced(function* (
        path: string,
        submodules: ReadonlyArray<string>,
        ignored: ReadonlySet<string>
      ) {
        for (const submodule of submodules) {
          const folder = paths.join(path, submodule)
          const files = yield* orMissing(fs.readDirectory(folder))
          if (files !== undefined && files.length > 0) return folder
        }
        let folders = [""]
        while (folders.length > 0) {
          const listed = yield* Effect.forEach(
            folders,
            (folder) =>
              fs.readDirectoryEntries(paths.join(path, folder)).pipe(
                Effect.mapError(folderError),
                Effect.map((entries) => ({ folder, entries }))
              ),
            { concurrency: 16 }
          )
          const nested = listed.find(
            ({ folder, entries }) => folder !== "" && entries.some(({ name }) => isGit(name))
          )
          if (nested !== undefined) return paths.join(path, nested.folder)
          folders = listed.flatMap(({ folder, entries }) =>
            entries
              .filter(({ name, type }) => type === "Directory" && !isGit(name))
              .map(({ name }) => `${folder}${name}/`)
              .filter((inside) => !ignored.has(inside))
          )
        }
        return undefined
      })

      /**
       * The first file that differs from what is committed, in a folder whose
       * `git status` is clean. That goes by the index, which can be told not
       * to look at a file (`git update-index --assume-unchanged`), and which
       * takes a file with the same size and time to be the same. A new index
       * knows nothing yet, so git reads and compares every file.
       */
      const findHiddenChange = Effect.fnUntraced(function* (path: string) {
        const folder = yield* fs.makeTempDirectoryScoped().pipe(Effect.mapError(folderError))
        const options = { indexFile: paths.join(folder, "index") }
        yield* git.run(path, ["read-tree", "HEAD"], options)
        const changes = yield* git.run(
          path,
          [
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--no-renames",
            "--ignore-submodules=none"
          ],
          options
        )
        // Two letters, a space and the path. A file that is not there, as in
        // a sparse checkout, is no loss.
        return records(changes)
          .find((change) => change[1] !== "D")
          ?.slice(3)
      }, Effect.scoped)

      /** Fails if removing the worktree would lose work. */
      const checkRemovable = Effect.fnUntraced(function* (
        repository: Repository,
        { sessionId, path }: Place,
        worktree: Worktree
      ) {
        const { adminFolder, folderExists } = worktree
        const inWorktree: InWorktree = (args) =>
          folderExists
            ? git.run(path, args)
            : git.run(repository.commonDir, args, { gitDir: adminFolder })
        const hiddenWork = (reason: string) =>
          Effect.fail(
            new WorktreeHasHiddenWork({
              sessionId,
              path,
              reason: folderExists
                ? reason
                : `${reason} The folder itself is gone. Put it back, or, if none of this is needed, run in the repository: git worktree remove '${path}'`
            })
          )

        const head = yield* inWorktree(["rev-parse", "--verify", "--quiet", "HEAD"]).pipe(
          Effect.map(line),
          // With `--quiet`, 1 means that HEAD is a branch with no commits.
          Effect.catchTag("GitCommandFailed", (error) =>
            error.exitCode === 1 ? Effect.undefined : Effect.fail(error)
          )
        )
        const ignored = new Set<string>()
        if (folderExists) {
          const entries = records(
            yield* inWorktree([
              "status",
              "--porcelain",
              "-z",
              "--untracked-files=all",
              "--ignored=matching",
              "--no-renames",
              "--ignore-submodules=none"
            ])
          )
          for (const entry of entries) {
            if (!entry.startsWith("!! ")) {
              return yield* new WorktreeHasUncommittedChanges({ sessionId, path })
            }
            ignored.add(entry.slice(3))
          }
        } else {
          const staged = yield* inWorktree(
            head === undefined
              ? ["ls-files", "-z"]
              : ["diff-index", "--cached", "--name-only", "-z", "HEAD", "--"]
          )
          if (staged !== "") {
            return yield* hiddenWork("Git still holds changes that were staged there.")
          }
        }

        const operation = yield* findOperation(repository, inWorktree, worktree)
        if (operation !== undefined) {
          return yield* hiddenWork(
            `A ${operation} is unfinished there. Finish or abort it, then try again.`
          )
        }
        const ref = line(
          yield* inWorktree([
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "refs/worktree",
            "refs/bisect",
            "refs/rewritten"
          ])
        )
        if (ref !== "") {
          return yield* hiddenWork(
            `The ref ${ref} is this worktree's own, and what it points to may be nowhere else. If it is needed, give it a branch. Then delete it there with: git update-ref -d ${ref}`
          )
        }
        if (head !== undefined && !(yield* isHeld(repository, head))) {
          return yield* new WorktreeHasDetachedCommits({ sessionId, path, commit: head })
        }
        const modules = paths.join(adminFolder, "modules")
        if (yield* exists(modules)) {
          return yield* new WorktreeHasSubmodules({ sessionId, path, nested: modules })
        }
        if (!folderExists) return

        // `<mode> <object> <stage><tab><path>` for each file.
        const submodules = records(yield* inWorktree(["ls-files", "--stage", "-z"]))
          .filter((file) => file.startsWith("160000 "))
          .map((file) => file.slice(file.indexOf("\t") + 1))
        const nested = yield* findNested(path, submodules, ignored)
        if (nested !== undefined) {
          return yield* new WorktreeHasSubmodules({ sessionId, path, nested })
        }
        // Last, because git's own check, right after this, cannot see these.
        const changed = head === undefined ? undefined : yield* findHiddenChange(path)
        if (changed !== undefined) {
          return yield* hiddenWork(
            `${changed} differs from what is committed, but git status does not show it. Either git was told not to look at it, which "git update-index --no-assume-unchanged --no-skip-worktree" undoes, or its size and time did not change, and saving it again helps. Then commit or undo the change.`
          )
        }
      })

      /**
       * Removes the worktree, if there is one. Git checks for changes once more
       * right before it deletes anything, and is never told not to. Never
       * `git worktree prune`: it would also drop the user's own worktrees
       * whose folders are away, on an unmounted disk say.
       */
      const removeWorktree = Effect.fnUntraced(function* (repository: Repository, place: Place) {
        const { sessionId, path } = place
        const worktree = yield* findWorktree(repository, place)
        if (worktree === undefined) return
        yield* checkRemovable(repository, place, worktree)
        yield* git
          .run(repository.path, ["worktree", "remove", path])
          .pipe(
            Effect.catchTag("GitCommandFailed", (error) =>
              Effect.fail(
                /contains modified or untracked files/.test(error.stderr)
                  ? new WorktreeHasUncommittedChanges({ sessionId, path })
                  : /containing submodules/.test(error.stderr)
                    ? new WorktreeHasSubmodules({ sessionId, path, nested: path })
                    : error
              )
            )
          )
      })

      /**
       * Deletes the session's branch if its commits are also elsewhere. With
       * `git branch`, which refuses one that any checkout uses, be it for a
       * rebase.
       */
      const removeBranch = (repository: Repository, { branch }: Place) =>
        Effect.gen(function* () {
          const found = yield* findBranch(repository, branch)
          if (found === undefined) return "missing"
          if (found.isSymbolic || !(yield* isHeld(repository, found.commit, branch))) return "kept"
          yield* git.run(repository.path, ["branch", "-D", branch])
          return "deleted"
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`The branch ${branch} was kept`, error).pipe(
              Effect.as<RemovedWorktree["branch"]>("kept")
            )
          )
        )

      const undo = Effect.fn("Worktrees.undo")(function* (repository: Repository, place: Place) {
        yield* removeWorktree(repository, place).pipe(
          logged(`The worktree ${place.path} was not removed`)
        )
        yield* removeBranch(repository, place).pipe(
          logged(`The branch ${place.branch} was not removed`)
        )
      })

      const isOnBranch = (path: string, branch: string) =>
        git.run(path, ["symbolic-ref", "--quiet", "HEAD"]).pipe(
          Effect.map((output) => line(output) === `refs/heads/${branch}`),
          Effect.catchTag("GitCommandFailed", () => Effect.succeed(false))
        )

      /**
       * Git's own folder for the worktree that `git worktree add` made, if it
       * is still what git made: in its place and on the session's branch. A
       * hook can have changed that. Nothing if git made none, or removed it.
       */
      const findMade = Effect.fnUntraced(function* (
        repository: Repository,
        { sessionId, path, branch }: Place,
        before: ReadonlyArray<string>
      ) {
        // Git names the folder after the last part of the path, with a number
        // if that is taken. Nobody else's worktree is called after the session.
        const made = (yield* adminFolders(repository)).filter(
          (folder) => paths.basename(folder).startsWith(sessionId) && !before.includes(folder)
        )
        if (made.length === 0) return undefined
        const intact =
          made.length === 1 &&
          (yield* adminFolderAt(repository, path)) === made[0] &&
          (yield* isOnBranch(path, branch))
        return intact ? made[0] : yield* new WorktreeChangedByHook({ path, branch })
      })

      /** Marks a worktree as the session's, from which on it can be removed. */
      const mark = (adminFolder: string, sessionId: SessionId) =>
        fs
          .writeFileString(paths.join(adminFolder, markName), sessionId)
          .pipe(Effect.mapError(folderError))

      /** Undoes a `create` that failed or was interrupted, however far it got. */
      const undoUnfinished = Effect.fnUntraced(function* (
        repository: Repository,
        place: Place,
        before: ReadonlyArray<string>
      ) {
        const { path, sessionId } = place
        yield* Effect.gen(function* () {
          const made = yield* findMade(repository, place, before)
          // Git may have been stopped when the worktree was complete.
          if (made !== undefined) return yield* mark(made, sessionId)
          // The folder that `create` made, which git had not used yet or has
          // emptied. Only an empty one can be deleted this way.
          const files = yield* orMissing(fs.readDirectory(path))
          if (files?.length === 0) yield* fs.remove(path)
        }).pipe(
          Effect.timeout("30 seconds"),
          Effect.matchEffect({
            onSuccess: () => undo(repository, place),
            onFailure: (error) => Effect.logWarning(`Whatever is at ${path} was left there`, error)
          })
        )
      })

      const createWorktree = Effect.fnUntraced(function* (
        repository: Repository,
        sessionId: SessionId
      ) {
        const commit = yield* headCommit(repository)
        yield* fs
          .makeDirectory(worktreesFolder, { recursive: true })
          .pipe(Effect.mapError(folderError))
        const place = yield* placeOf(sessionId)
        const { path, branch } = place
        const alreadyExists = new WorktreeAlreadyExists({ sessionId, path, branch })

        const known = records(
          yield* git.run(repository.path, ["worktree", "list", "--porcelain", "-z"])
        )
        if (
          known.includes(`worktree ${path}`) ||
          (yield* findBranch(repository, branch)) !== undefined
        ) {
          return yield* alreadyExists
        }
        const before = yield* adminFolders(repository)
        // Git accepts an empty folder. Making it here, which fails if anything
        // is there, is what makes it the session's.
        yield* fs
          .makeDirectory(path)
          .pipe(
            Effect.mapError((error) =>
              error.reason._tag === "AlreadyExists" ? alreadyExists : folderError(error)
            )
          )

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
            // Git exits with the `post-checkout` hook's exit code, after the
            // worktree is complete. When git itself fails, it removes the
            // worktree before it exits.
            Effect.catchTag("GitCommandFailed", (error) =>
              error.exitCode === null ? Effect.fail(error) : Effect.succeed(error)
            ),
            Effect.tap((failure) =>
              Effect.gen(function* () {
                const made = yield* findMade(repository, place, before)
                if (made === undefined) {
                  return yield* failure ?? new WorktreeChangedByHook({ path, branch })
                }
                yield* mark(made, sessionId)
                if (failure === undefined) return
                yield* Effect.logWarning("A post-checkout hook failed in a new worktree", failure)
              })
            ),
            Effect.map((failure) => failure?.stderr),
            Effect.onError(() => undoUnfinished(repository, place, before))
          )

        const created: CreatedCheckout = {
          checkout: { type: "worktree", path, branch, removed: false },
          hookFailure,
          discard: undo(repository, place).pipe(exclusively(repository))
        }
        return created
      })

      const create = Effect.fn("Worktrees.create")(function* (options: {
        readonly sessionId: SessionId
        readonly projectPath: string
        readonly type?: KnownCheckout["type"] | undefined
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

      const remove = Effect.fn("Worktrees.remove")(function* ({
        sessionId,
        projectPath,
        checkout
      }: {
        readonly sessionId: SessionId
        readonly projectPath: string
        readonly checkout: WorktreeCheckout
      }) {
        const place = yield* placeOf(sessionId)
        if (checkout.path !== place.path || checkout.branch !== place.branch) {
          return yield* new WorktreeNotLinked({
            sessionId,
            path: checkout.path,
            message: `The session's record has the worktree ${checkout.path} on the branch ${checkout.branch}, but its worktree should be ${place.path} on ${place.branch}. Nothing was removed. If the Agent Manager's data directory was moved or changed, move it back, then try again.`
          })
        }
        const repository = yield* resolveForRemoval(projectPath, place.path)
        return yield* Effect.gen(function* () {
          yield* removeWorktree(repository, place)
          const removed: RemovedWorktree = { branch: yield* removeBranch(repository, place) }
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
