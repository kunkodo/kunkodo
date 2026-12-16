import {
  type KnownCheckout,
  type NotGitRepository,
  type SessionId,
  WorktreeError,
  type WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import { Context, Effect, FileSystem, Layer, References } from "effect"
import type { GitError } from "./Git.ts"
import { explainGitError } from "./GitFailure.ts"
import { type WorktreeFolderError, Worktrees } from "./Worktrees.ts"

/** A checkout ready for a session, whichever kind it is. */
export interface CreatedCheckout {
  readonly checkout: KnownCheckout
  /**
   * What the repository's `post-checkout` hook wrote when it failed. The
   * checkout can be used all the same.
   */
  readonly hookFailure: string | undefined
  /**
   * Undoes `create` for a session that does not come to exist. A worktree that
   * a hook left files in is kept. Logs what it does not delete.
   */
  readonly discard: Effect.Effect<void>
}

/**
 * How long `create` and `remove` may take, waiting for other work on the same
 * repository included. A `post-checkout` hook can install dependencies, so it
 * gets some time; one that hangs must not block the repository for good.
 */
const timeLimit = "2 minutes"

const worktreeError = (message: string) => Effect.fail(new WorktreeError({ message }))

const gitFailed = (folder: string) => (error: GitError) =>
  explainGitError(error, folder).pipe(Effect.flatMap(worktreeError))

const folderFailed = (error: WorktreeFolderError) =>
  Effect.logWarning("A worktree's folder could not be used", error).pipe(
    Effect.andThen(
      worktreeError(
        "The worktree's folder could not be read or written. Check the free space and the permissions of the Agent Manager's data directory. Its log says what failed."
      )
    )
  )

/**
 * The git work the session manager needs: a working folder for a session to
 * run in, and its removal. It touches no store.
 *
 * The manager runs `create` and `remove` uninterruptibly, so each is limited
 * to `timeLimit`, and then to the time the clean-up may take.
 */
export class SessionCheckouts extends Context.Service<
  SessionCheckouts,
  {
    /**
     * Gives a new session its working folder: a worktree of its own on the
     * branch `kunkodo/<session id>`, or the project's own folder. When it
     * fails, it leaves nothing behind but what a hook made.
     */
    create(options: {
      readonly sessionId: SessionId
      /** The project's repository. */
      readonly projectPath: string
      readonly type: KnownCheckout["type"]
    }): Effect.Effect<CreatedCheckout, NotGitRepository | WorktreeError>
    /**
     * Removes a closed session's worktree. Refuses when that would lose work.
     * Succeeds when the worktree is already gone: if recording a removal
     * fails, the engineer removes it again.
     */
    remove(options: {
      readonly sessionId: SessionId
      readonly projectPath: string
      readonly checkout: Extract<KnownCheckout, { readonly type: "worktree" }>
    }): Effect.Effect<void, WorktreeHasUncommittedChanges | WorktreeError>
  }
>()("kunkodo/agent-manager/SessionCheckouts") {
  /** Over `Worktrees`, with its errors turned into the protocol's. */
  static readonly layerNoDeps = Layer.effect(
    SessionCheckouts,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktrees = yield* Worktrees

      const create: SessionCheckouts["Service"]["create"] = Effect.fn("SessionCheckouts.create")((
        options
      ) => {
        const { projectPath } = options
        return worktrees.create(options).pipe(
          // A checkout that is ready must not be lost to the time limit. The
          // fiber then gives way only where it waits for something, and the
          // last such place is inside `create`, which undoes its work.
          Effect.provideService(References.PreventSchedulerYield, true),
          Effect.timeoutOrElse({
            duration: timeLimit,
            orElse: () =>
              worktreeError(
                `Making the worktree took more than ${timeLimit}, so it was stopped. If the repository has a post-checkout hook, check that it finishes. What the hook had already made is kept, and the Agent Manager's log says where. You can also start the session on the shared checkout.`
              )
          }),
          Effect.catchTags({
            RepositoryHasNoWorkingTree: ({ message }) => worktreeError(message),
            RepositoryHasNoCommits: ({ message }) =>
              worktreeError(
                `${message}. Make a first commit, or start the session on the shared checkout.`
              ),
            WorktreeAlreadyExists: ({ message }) => worktreeError(`${message}. Try again.`),
            WorktreeChangedByHook: ({ message }) => worktreeError(message),
            WorktreeFolderError: folderFailed,
            GitNotInstalled: gitFailed(projectPath),
            GitCommandFailed: gitFailed(projectPath)
          })
        )
      })

      const remove: SessionCheckouts["Service"]["remove"] = Effect.fn("SessionCheckouts.remove")((
        options
      ) => {
        const { projectPath, checkout } = options
        return worktrees.remove(options).pipe(
          Effect.asVoid,
          Effect.timeoutOrElse({
            duration: timeLimit,
            orElse: () =>
              worktreeError(
                `Removing the worktree took more than ${timeLimit}, so it was stopped, and part of it may be deleted already. Look at what is left in ${checkout.path}. If nothing there is needed, delete the folder by hand, then remove the worktree again.`
              )
          }),
          Effect.catchTags({
            NotGitRepository: () =>
              fs.exists(checkout.path).pipe(
                // Not known to be gone, so the user has to look.
                Effect.orElseSucceed(() => true),
                Effect.flatMap((exists) =>
                  exists
                    ? worktreeError(
                        `The project's repository is no longer at ${projectPath}, so the worktree cannot be checked for work that would be lost. If you moved the repository, move it back, then try again. If it is gone for good, and nothing in ${checkout.path} is needed, delete that folder by hand, then remove the worktree again.`
                      )
                    : // Both are gone: there is nothing left to remove.
                      Effect.void
                )
              ),
            RepositoryHasNoWorkingTree: ({ message }) => worktreeError(message),
            WorktreeHasDetachedCommits: ({ message }) => worktreeError(message),
            WorktreeHasSubmodules: ({ message }) => worktreeError(message),
            WorktreeHasHiddenWork: ({ message }) => worktreeError(message),
            WorktreeNotLinked: ({ message }) => worktreeError(message),
            WorktreeFolderError: folderFailed,
            GitNotInstalled: gitFailed(projectPath),
            GitCommandFailed: gitFailed(projectPath)
          })
        )
      })

      return SessionCheckouts.of({ create, remove })
    })
  )
}
