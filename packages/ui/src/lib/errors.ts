import { describeProblem } from "./agents.ts"

/** An error as a client call rejects with it: tagged, from the Agent Manager or the transport. */
interface Tagged {
  readonly _tag: string
  readonly [field: string]: unknown
}

export const isTagged = (error: unknown): error is Tagged =>
  typeof error === "object" &&
  error !== null &&
  typeof (error as { _tag?: unknown })._tag === "string"

const text = (value: unknown) => (typeof value === "string" ? value : "")

/**
 * One sentence for the engineer about a failed call: what the Agent Manager
 * refused and why, or that it could not be reached. Never more of the error
 * than its own fields meant for clients (agent-manager-core 0011). `name`
 * gives a refused mode or model its name (`configValueName`).
 */
export const describeError = (
  error: unknown,
  name: (configId: string, value: string) => string = (_, value) => value
): string => {
  if (!isTagged(error)) return "Something went wrong. Try again."
  switch (error._tag) {
    case "ProjectAlreadyRegistered":
      return `A project at ${text(error["path"])} is already registered.`
    case "NotGitRepository":
      return `${text(error["path"])} is not a git repository.`
    case "ProjectHasOpenSessions":
      return "The project has open sessions. Close them first."
    case "ProjectNotFound":
      return "The project is no longer registered."
    case "AgentCliMissing":
      return describeProblem(text(error["agent"]), {
        kind: "missing",
        requiredVersion: text(error["requiredVersion"])
      })
    case "AgentCliTooOld":
      return describeProblem(text(error["agent"]), {
        kind: "too-old",
        version: text(error["foundVersion"]),
        requiredVersion: text(error["requiredVersion"])
      })
    case "AgentNotLoggedIn":
      return describeProblem(text(error["agent"]), { kind: "logged-out" })
    case "CheckerAgentChanged":
      return "The checker's agent was changed elsewhere. Choose a model again."
    case "InvalidConfigOption":
      return `The agent does not accept the ${text(error["configId"])} "${name(text(error["configId"]), text(error["value"]))}".`
    case "GitError":
    case "WorktreeError":
    case "AgentError":
      return text(error["message"]) || "The Agent Manager could not do that."
    case "SessionNotFound":
      return "The session no longer exists."
    case "SessionClosed":
      return "The session is closed."
    case "SessionNotClosed":
      return "Close the session before removing its worktree."
    case "SessionHasNoWorktree":
      return "The session has no worktree to remove."
    case "WorktreeHasUncommittedChanges":
      return `The worktree at ${text(error["path"])} has uncommitted or untracked files. Save or remove them before trying again.`
    case "PermissionAlreadyAnswered":
    case "QuestionAlreadyAnswered":
      return "This request was already answered."
    case "PermissionRequestNotFound":
    case "QuestionRequestNotFound":
      return "The request is no longer available."
    case "InvalidQuestionAnswer":
      return "The agent declined these answers. Check each question and try again."
    case "FeedUnavailable":
    case "CommitFailed":
      return "The transcript is unavailable. Reopen the session before trying again."
    case "StoreError":
      return "The Agent Manager could not read or write its data."
    case "RpcClientError":
      return "The Agent Manager cannot be reached. Try again once it is connected."
    default:
      return "Something went wrong. Try again."
  }
}
