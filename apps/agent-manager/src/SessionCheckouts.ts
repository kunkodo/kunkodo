import type {
  Checkout,
  NotGitRepository,
  SessionId,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "@kunkodo/protocol"
import { Context, type Effect } from "effect"

/** A checkout ready for a session, whichever kind it is. */
export interface CreatedCheckout {
  readonly checkout: Checkout
  /**
   * What the repository's `post-checkout` hook wrote when it failed. The
   * checkout can be used all the same.
   */
  readonly hookFailure: string | undefined
  /**
   * Undoes `create` for a session that does not come to exist: nothing has
   * run in it, so the worktree and its branch go without any check. Logs what
   * it cannot delete.
   */
  readonly discard: Effect.Effect<void>
}

/**
 * The git work the session manager needs: a working folder for a session to
 * run in, and its removal. It touches no store. Shaped after the `Worktrees`
 * service, which is to be adapted to it.
 *
 * The manager runs `create` and `remove` uninterruptibly, so each has to
 * bound how long it can take.
 */
export class SessionCheckouts extends Context.Service<
  SessionCheckouts,
  {
    /**
     * Gives a new session its working folder: a worktree of its own on the
     * branch `kunkodo/<session id>`, or the project's own folder. When it
     * fails, it leaves nothing behind.
     */
    create(options: {
      readonly sessionId: SessionId
      /** The project's repository. */
      readonly projectPath: string
      readonly type: Checkout["type"]
    }): Effect.Effect<CreatedCheckout, NotGitRepository | WorktreeError>
    /**
     * Removes a closed session's worktree. Refuses when that would lose work.
     * Succeeds when the worktree is already gone: if recording a removal
     * fails, the engineer removes it again.
     */
    remove(options: {
      readonly sessionId: SessionId
      readonly projectPath: string
      readonly checkout: Extract<Checkout, { readonly type: "worktree" }>
    }): Effect.Effect<void, WorktreeHasUncommittedChanges | WorktreeError>
  }
>()("kunkodo/agent-manager/SessionCheckouts") {}
