import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { HealthStatus } from "./Health.ts"
import { PermissionRequestId, ProjectId, SessionId, UserMessageId } from "./Ids.ts"
import {
  AgentCliMissing,
  AgentCliTooOld,
  AgentError,
  InvalidConfigOption,
  InvalidPermissionOption,
  NotGitRepository,
  PermissionAlreadyAnswered,
  PermissionRequestNotFound,
  ProjectHasOpenSessions,
  ProjectNotFound,
  SessionClosed,
  SessionNotFound,
  StoreError,
  WorktreeError,
  WorktreeHasUncommittedChanges
} from "./ManagerErrors.ts"
import { PermissionOutcome, PermissionRequest } from "./Permission.ts"
import { AgentKind, ConfigId, Project, Session } from "./Session.ts"
import { ContentBlock, SessionUpdateEnvelope } from "./SessionUpdate.ts"

/** The server serves only this subset until the session handlers are installed. */
export const ClientManagerHealthRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never })
)

const ProjectRpcs = RpcGroup.make(
  Rpc.make("RegisterProject", {
    payload: { name: Schema.NonEmptyString, path: Schema.NonEmptyString },
    success: Project,
    error: Schema.Union([NotGitRepository, WorktreeError, StoreError])
  }),
  Rpc.make("ListProjects", {
    payload: Schema.Void,
    success: Schema.Array(Project),
    error: StoreError
  }),
  Rpc.make("RemoveProject", {
    payload: { projectId: ProjectId },
    success: Schema.Void,
    error: Schema.Union([ProjectNotFound, ProjectHasOpenSessions, StoreError])
  })
)

const ReadSessionError = Schema.Union([SessionNotFound, StoreError])
const ControlSessionError = Schema.Union([ReadSessionError, SessionClosed, AgentError])
const StartAgentError = Schema.Union([AgentCliMissing, AgentCliTooOld, AgentError])
const SessionRpcs = RpcGroup.make(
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
  Rpc.make("PromptSession", {
    payload: {
      sessionId: SessionId,
      prompt: Schema.NonEmptyArray(ContentBlock),
      idempotencyKey: Schema.optionalKey(Schema.String.check(Schema.isBetweenCodePoints(1, 255)))
    },
    // Acknowledge insertion immediately. Turn completion arrives on SessionUpdates.
    success: Schema.Struct({ messageId: UserMessageId }),
    error: Schema.Union([ReadSessionError, SessionClosed, StartAgentError])
  }),
  Rpc.make("CancelSession", {
    payload: { sessionId: SessionId },
    success: Schema.Void,
    error: ControlSessionError
  }),
  Rpc.make("CloseSession", {
    payload: { sessionId: SessionId },
    success: Schema.Void,
    error: ControlSessionError
  }),
  Rpc.make("SetSessionConfig", {
    payload: { sessionId: SessionId, configId: ConfigId, value: Schema.NonEmptyString },
    success: Session,
    error: Schema.Union([ReadSessionError, SessionClosed, StartAgentError, InvalidConfigOption])
  }),
  // Replay cursors strictly greater than after (default zero), then continue live.
  Rpc.make("SessionUpdates", {
    payload: { sessionId: SessionId, after: Schema.optionalKey(Schema.Natural) },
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
    error: Schema.Union([ReadSessionError, WorktreeHasUncommittedChanges, WorktreeError])
  })
)

/** Client ↔ Agent Manager over WebSocket (decision 0021). */
export const ClientManagerRpcs = ClientManagerHealthRpcs.merge(ProjectRpcs, SessionRpcs)
