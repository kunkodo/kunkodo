import { Schema } from "effect"
import { PermissionRequestId, QuestionRequestId, ProjectId, SessionId } from "./Ids.ts"
import { AgentKind, ConfigId } from "./Session.ts"

export class ProjectAlreadyRegistered extends Schema.TaggedError<
  ProjectAlreadyRegistered,
  { readonly brand: unique symbol }
>()("ProjectAlreadyRegistered", { path: Schema.NonEmptyString, projectId: ProjectId }) {}

export class ProjectNotFound extends Schema.TaggedError<
  ProjectNotFound,
  { readonly brand: unique symbol }
>()("ProjectNotFound", {
  projectId: ProjectId
}) {}

export class NotGitRepository extends Schema.TaggedError<
  NotGitRepository,
  { readonly brand: unique symbol }
>()("NotGitRepository", {
  path: Schema.String
}) {}

export class ProjectHasOpenSessions extends Schema.TaggedError<
  ProjectHasOpenSessions,
  { readonly brand: unique symbol }
>()("ProjectHasOpenSessions", { projectId: ProjectId }) {}

export class SessionNotFound extends Schema.TaggedError<
  SessionNotFound,
  { readonly brand: unique symbol }
>()("SessionNotFound", {
  sessionId: SessionId
}) {}

export class SessionNotClosed extends Schema.TaggedError<
  SessionNotClosed,
  { readonly brand: unique symbol }
>()("SessionNotClosed", { sessionId: SessionId }) {}

export class SessionHasNoWorktree extends Schema.TaggedError<
  SessionHasNoWorktree,
  { readonly brand: unique symbol }
>()("SessionHasNoWorktree", { sessionId: SessionId }) {}

export class SessionClosed extends Schema.TaggedError<
  SessionClosed,
  { readonly brand: unique symbol }
>()("SessionClosed", {
  sessionId: SessionId
}) {}

/** A checker session takes no events: it checks one report, and is closed. */
export class SessionIsChecker extends Schema.TaggedError<
  SessionIsChecker,
  { readonly brand: unique symbol }
>()("SessionIsChecker", {
  sessionId: SessionId
}) {}

export class PermissionRequestNotFound extends Schema.TaggedError<
  PermissionRequestNotFound,
  { readonly brand: unique symbol }
>()("PermissionRequestNotFound", { requestId: PermissionRequestId }) {}

export class PermissionAlreadyAnswered extends Schema.TaggedError<
  PermissionAlreadyAnswered,
  { readonly brand: unique symbol }
>()("PermissionAlreadyAnswered", { requestId: PermissionRequestId }) {}

export class InvalidPermissionOption extends Schema.TaggedError<
  InvalidPermissionOption,
  { readonly brand: unique symbol }
>()("InvalidPermissionOption", { requestId: PermissionRequestId, optionId: Schema.String }) {}

export class QuestionRequestNotFound extends Schema.TaggedError<
  QuestionRequestNotFound,
  { readonly brand: unique symbol }
>()("QuestionRequestNotFound", { requestId: QuestionRequestId }) {}

export class QuestionAlreadyAnswered extends Schema.TaggedError<
  QuestionAlreadyAnswered,
  { readonly brand: unique symbol }
>()("QuestionAlreadyAnswered", { requestId: QuestionRequestId }) {}

export class InvalidQuestionAnswer extends Schema.TaggedError<
  InvalidQuestionAnswer,
  { readonly brand: unique symbol }
>()("InvalidQuestionAnswer", { requestId: QuestionRequestId }) {}

export class AgentNotLoggedIn extends Schema.TaggedError<
  AgentNotLoggedIn,
  { readonly brand: unique symbol }
>()("AgentNotLoggedIn", { agent: AgentKind }) {}

export class AgentCliMissing extends Schema.TaggedError<
  AgentCliMissing,
  { readonly brand: unique symbol }
>()("AgentCliMissing", {
  agent: AgentKind,
  requiredVersion: Schema.NonEmptyString
}) {}

export class AgentCliTooOld extends Schema.TaggedError<
  AgentCliTooOld,
  { readonly brand: unique symbol }
>()("AgentCliTooOld", {
  agent: AgentKind,
  foundVersion: Schema.NonEmptyString,
  requiredVersion: Schema.NonEmptyString
}) {}

export class GitError extends Schema.TaggedError<GitError, { readonly brand: unique symbol }>()(
  "GitError",
  { message: Schema.String }
) {}

/**
 * A checker model was chosen for an agent that is no longer the checker's:
 * another client changed it. `agent` is the checker's agent now, absent for
 * the reporting session's.
 */
export class CheckerAgentChanged extends Schema.TaggedError<
  CheckerAgentChanged,
  { readonly brand: unique symbol }
>()("CheckerAgentChanged", { agent: Schema.optionalKey(AgentKind) }) {}

export class InvalidConfigOption extends Schema.TaggedError<
  InvalidConfigOption,
  { readonly brand: unique symbol }
>()("InvalidConfigOption", { configId: ConfigId, value: Schema.String }) {}

export class WorktreeHasUncommittedChanges extends Schema.TaggedError<
  WorktreeHasUncommittedChanges,
  { readonly brand: unique symbol }
>()("WorktreeHasUncommittedChanges", { sessionId: SessionId, path: Schema.String }) {}

// Only send client-facing details across the boundary. Keep causes, driver
// resume ids and process output local to the Agent Manager.
export class WorktreeError extends Schema.TaggedError<
  WorktreeError,
  { readonly brand: unique symbol }
>()("WorktreeError", {
  message: Schema.String
}) {}

export class AgentError extends Schema.TaggedError<AgentError, { readonly brand: unique symbol }>()(
  "AgentError",
  {
    agent: AgentKind,
    message: Schema.String
  }
) {}

export class StoreError extends Schema.TaggedError<StoreError, { readonly brand: unique symbol }>()(
  "StoreError",
  {
    message: Schema.String
  }
) {}
