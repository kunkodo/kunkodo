import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { Prompt } from "./Content.ts"
import { HealthStatus } from "./Health.ts"
import { IdempotencyKey, PermissionRequestId, ProjectId, SessionId, UserMessageId } from "./Ids.ts"
import {
  AgentCliMissing,
  AgentCliTooOld,
  AgentError,
  AgentNotLoggedIn,
  GitError,
  InvalidConfigOption,
  InvalidPermissionOption,
  NotGitRepository,
  PermissionAlreadyAnswered,
  PermissionRequestNotFound,
  ProjectAlreadyRegistered,
  ProjectHasOpenSessions,
  ProjectNotFound,
  SessionClosed,
  SessionHasNoWorktree,
  SessionNotClosed,
  SessionNotFound,
  StoreError,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "./ManagerErrors.ts"
import { PermissionOutcome, PermissionRequest } from "./Permission.ts"
import { AbsolutePath, AgentKind, AgentStatus, ConfigId, Project, Session } from "./Session.ts"
import { SessionUpdateEnvelope, SessionUpdatePage, SessionUpdateRange } from "./SessionUpdate.ts"

/** The server serves only this subset until the session handlers are installed. */
export const ClientManagerHealthRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never })
)

const ProjectRpcs = RpcGroup.make(
  Rpc.make("RegisterProject", {
    payload: { name: Schema.NonEmptyString, path: AbsolutePath },
    success: Project,
    error: Schema.Union([ProjectAlreadyRegistered, NotGitRepository, GitError, StoreError])
  }),
  Rpc.make("ListProjects", {
    payload: { includeRemoved: Schema.optionalKey(Schema.Boolean) },
    success: Schema.Array(Project),
    error: StoreError
  }),
  // Soft removal keeps the project id valid for its closed sessions.
  Rpc.make("RemoveProject", {
    payload: { projectId: ProjectId },
    success: Schema.Void,
    error: Schema.Union([ProjectNotFound, ProjectHasOpenSessions, StoreError])
  })
)

const ReadSessionError = Schema.Union([SessionNotFound, StoreError])
const StartAgentError = Schema.Union([
  AgentCliMissing,
  AgentCliTooOld,
  AgentNotLoggedIn,
  AgentError
])
const SessionRpcs = RpcGroup.make(
  Rpc.make("GetAgentStatus", {
    payload: { agent: AgentKind },
    success: AgentStatus,
    error: AgentError
  }),
  Rpc.make("CreateSession", {
    payload: {
      projectId: ProjectId,
      agent: AgentKind,
      title: Schema.optionalKey(Schema.NonEmptyString),
      // Omission asks for the default worktree on kunkodo/<session id>.
      checkout: Schema.optionalKey(Schema.Literals(["worktree", "shared"])),
      model: Schema.optionalKey(Schema.NonEmptyString),
      mode: Schema.optionalKey(Schema.NonEmptyString)
    },
    success: Session,
    error: Schema.Union([
      ProjectNotFound,
      NotGitRepository,
      InvalidConfigOption,
      StartAgentError,
      WorktreeError,
      StoreError
    ])
  }),
  // A removed project still lists its sessions. Only a missing id is unknown.
  Rpc.make("ListSessions", {
    payload: { projectId: Schema.optionalKey(ProjectId) },
    success: Schema.Array(Session),
    error: Schema.Union([ProjectNotFound, StoreError])
  }),
  Rpc.make("GetSession", {
    payload: { sessionId: SessionId },
    success: Session,
    error: ReadSessionError
  }),
  // Log user_message on acceptance, even when held for a later turn. The
  // returned messageId is already durable. Keys are scoped to this session
  // and persist across restarts for the lifetime of its log. A retry inserts
  // nothing and returns the first messageId, even for a different prompt.
  Rpc.make("PromptSession", {
    payload: {
      sessionId: SessionId,
      prompt: Prompt,
      idempotencyKey: Schema.optionalKey(IdempotencyKey)
    },
    success: Schema.Struct({ messageId: UserMessageId }),
    error: Schema.Union([ReadSessionError, SessionClosed, StartAgentError])
  }),
  // Stop the running turn and drop every held prompt. Log a notice with
  // the number of prompts dropped.
  Rpc.make("CancelSession", {
    payload: { sessionId: SessionId },
    success: Schema.Void,
    error: Schema.Union([ReadSessionError, SessionClosed, AgentError])
  }),
  // Closing again returns the original closed session.
  Rpc.make("CloseSession", {
    payload: { sessionId: SessionId },
    success: Session,
    error: Schema.Union([ReadSessionError, AgentError])
  }),
  Rpc.make("SetSessionConfig", {
    payload: { sessionId: SessionId, configId: ConfigId, value: Schema.NonEmptyString },
    success: Session,
    error: Schema.Union([ReadSessionError, SessionClosed, StartAgentError, InvalidConfigOption])
  }),
  // Both feeds start strictly after afterCursor (default zero). The head
  // covers the whole log, even when the page is empty or limited.
  Rpc.make("ReadSessionUpdates", {
    payload: { sessionId: SessionId, ...SessionUpdateRange.fields },
    success: SessionUpdatePage,
    error: ReadSessionError
  }),
  // Replay, then continue live.
  Rpc.make("SessionUpdates", {
    payload: { sessionId: SessionId, afterCursor: SessionUpdateRange.fields.afterCursor },
    stream: true,
    success: SessionUpdateEnvelope,
    error: ReadSessionError
  }),
  Rpc.make("AnswerPermissionRequest", {
    payload: { requestId: PermissionRequestId, outcome: PermissionOutcome },
    success: Schema.Void,
    error: Schema.Union([
      PermissionRequestNotFound,
      PermissionAlreadyAnswered,
      InvalidPermissionOption,
      AgentError,
      StoreError
    ])
  }),
  Rpc.make("ListPendingPermissionRequests", {
    payload: { sessionId: SessionId },
    success: Schema.Array(PermissionRequest),
    error: ReadSessionError
  }),
  Rpc.make("RemoveSessionWorktree", {
    payload: { sessionId: SessionId },
    success: Schema.Void,
    error: Schema.Union([
      ReadSessionError,
      SessionNotClosed,
      SessionHasNoWorktree,
      WorktreeHasUncommittedChanges,
      WorktreeError
    ])
  })
)

/** Client ↔ Agent Manager over WebSocket (decision 0021). */
export const ClientManagerRpcs = ClientManagerHealthRpcs.merge(ProjectRpcs, SessionRpcs)
