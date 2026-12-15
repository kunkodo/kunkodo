import { Effect } from "effect"
import type { GitError } from "./Git.ts"

/**
 * What to tell a client about a git command that failed in `folder`. Git's
 * own output, and that of the hooks it runs, stays in this process's log.
 */
export const explainGitError = Effect.fnUntraced(function* (error: GitError, folder: string) {
  if (error._tag === "GitNotInstalled") return `${error.message}. Install git, then try again.`
  yield* Effect.logWarning(`git ${error.operation} failed in ${folder}`, error)
  if (/dubious ownership/.test(error.stderr)) {
    return `git does not trust ${folder}, because another user owns it. If you trust it, run: git config --global --add safe.directory '${folder}'`
  }
  if (/locked working tree/.test(error.stderr)) {
    return `The worktree is locked. Unlock it by running "git worktree unlock" on it, then try again.`
  }
  const how = error.exitCode === null ? "did not finish" : `failed with exit code ${error.exitCode}`
  return `git ${error.operation} ${how} in ${folder}. Check that git works there. The Agent Manager's log has git's own message.`
})
