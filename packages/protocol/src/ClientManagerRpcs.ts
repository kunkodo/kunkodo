import { WorkflowExportPin } from "./WorkstreamTransfer.ts"
import {
  ForgeTokenInput,
  ForgeTokenRejected,
  ForgeWriteAccount,
  IntegrationKey
} from "./Integration.ts"
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { CheckerSettings, CheckerSettingsChange } from "./Checker.ts"
import { Prompt } from "./Content.ts"
import { HealthStatus } from "./Health.ts"
import {
  EnablementId,
  IdempotencyKey,
  WorkflowRunId,
  PermissionRequestId,
  QuestionRequestId,
  ProjectId,
  SessionId,
  UserMessageId,
  WorkstreamId
} from "./Ids.ts"
import {
  AgentCliMissing,
  AgentCliTooOld,
  AgentError,
  AgentNotLoggedIn,
  GitError,
  CheckerAgentChanged,
  InvalidConfigOption,
  InvalidPermissionOption,
  InvalidQuestionAnswer,
  QuestionAlreadyAnswered,
  QuestionRequestNotFound,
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
import { QuestionOutcome, QuestionRequest } from "./Question.ts"
import {
  AbsolutePath,
  AgentDefaults,
  AgentKind,
  AgentOptions,
  AgentStatus,
  ConfigId,
  DisplayName,
  Project,
  Session
} from "./Session.ts"
import { CreatedSession, FirstPrompt } from "./SessionCreation.ts"
import { SessionListCursor, SessionListUpdate } from "./SessionList.ts"
import { SessionUpdateEnvelope, SessionUpdatePage, SessionUpdateRange } from "./SessionUpdate.ts"

import {
  ChooseWorkflowVersionInput,
  EnableWorkflowInput,
  WorkflowEnablement,
  WorkflowEnablementPage,
  WorkflowFeedPosition,
  WorkflowRequestError,
  WorkflowRun,
  WorkflowRunPage,
  WorkflowRunPageCursor,
  WorkflowRunUpdate,
  WorkflowStepRun
} from "./WorkflowRun.ts"

// How a client knows that its feed has caught up with something it did
// (repo-scaffolding 0022). A call that changes a session answers with the
// cursor of the update that the change is logged as: the client shows its own
// guess until the session's feed has passed that cursor, and then what the
// feed says. A call that returns the `Session` has it as `headCursor`.
//
// A success that is `Void` can never get a field: a client that expects none
// refuses any value. So a new call returns a struct, even an empty one.
const Logged = Schema.Struct({ cursor: SessionUpdateEnvelope.fields.cursor })

// The Agent Manager itself. Its version comes first: a client reads it before
// it sends anything else, and an older Agent Manager is asked to stop, so that
// the newer one that the desktop app brings can start (client decision 0008).
// Keep both calls as they are, since a newer client sends them to an older
// Agent Manager.
const HealthRpcs = RpcGroup.make(
  Rpc.make("Health", { payload: Schema.Void, success: HealthStatus, error: Schema.Never }),
  // It answers, then stops as on SIGTERM: the connections, then the agent
  // processes, then the database. A running turn is cut off, and found
  // interrupted at the next start. The answer can be lost as the connection
  // closes, so a client waits for the port to stop answering instead.
  Rpc.make("Shutdown", { payload: Schema.Void, success: Schema.Struct({}), error: Schema.Never })
)

const ProjectRpcs = RpcGroup.make(
  Rpc.make("RegisterProject", {
    payload: { name: DisplayName, path: AbsolutePath },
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
const AnswerError = Schema.Union([
  PermissionRequestNotFound,
  PermissionAlreadyAnswered,
  InvalidPermissionOption,
  StoreError
])
const SessionRpcs = RpcGroup.make(
  Rpc.make("GetAgentStatus", {
    payload: { agent: AgentKind },
    success: AgentStatus,
    error: AgentError
  }),
  // The modes are the driver's own. The models are asked of the agent, which
  // takes a moment the first time. When it cannot be asked, as when its CLI
  // is missing, this still succeeds, with `modelsFrom: "fallback"`.
  Rpc.make("GetAgentOptions", {
    payload: { agent: AgentKind },
    success: AgentOptions,
    error: AgentError
  }),
  Rpc.make("GetAgentDefaults", {
    payload: { agent: AgentKind },
    success: AgentDefaults,
    error: Schema.Union([AgentError, StoreError])
  }),
  // The mode of every later session of the agent that is created without one.
  // Only the engineer chooses it, as they choose a session's mode: a mode that
  // loosens permissions (`AgentMode.loosens`) is theirs to make the default.
  Rpc.make("SetAgentDefaultMode", {
    payload: { agent: AgentKind, mode: Schema.NonEmptyString },
    success: AgentDefaults,
    error: Schema.Union([AgentError, InvalidConfigOption, StoreError])
  }),
  // The checker runs after turns that wrote decisions (decision-review 0025).
  // It is off until the engineer turns it on.
  Rpc.make("GetCheckerSettings", {
    payload: Schema.Struct({}),
    success: CheckerSettings,
    error: StoreError
  }),
  // Changes what is given, keeps the rest, and returns the settings as stored.
  // An agent without a driver, or a model that agent refuses, is refused, and
  // a model chosen for another agent than the stored one (`expectedAgent`).
  Rpc.make("SetCheckerSettings", {
    payload: CheckerSettingsChange,
    success: CheckerSettings,
    error: Schema.Union([AgentError, CheckerAgentChanged, InvalidConfigOption, StoreError])
  }),
  Rpc.make("CreateSession", {
    payload: {
      projectId: ProjectId,
      agent: AgentKind,
      // The current client always sends this. Older clients can still create
      // an empty session, optionally titled, and prompt it with PromptSession.
      firstPrompt: Schema.optionalKey(FirstPrompt),
      // The legacy title applies only when firstPrompt is omitted.
      title: Schema.optionalKey(DisplayName),
      // Omission asks for the default worktree on kunkodo/<session id>.
      checkout: Schema.optionalKey(Schema.Literals(["worktree", "shared"])),
      model: Schema.optionalKey(Schema.NonEmptyString),
      // Omission asks for the agent's default mode: see `GetAgentDefaults`.
      mode: Schema.optionalKey(Schema.NonEmptyString)
    },
    success: CreatedSession,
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
  // `cursor` is that of the message's `user_message`, for a retry too.
  Rpc.make("PromptSession", {
    payload: {
      sessionId: SessionId,
      prompt: Prompt,
      idempotencyKey: Schema.optionalKey(IdempotencyKey)
    },
    success: Schema.Struct({ messageId: UserMessageId, ...Logged.fields }),
    // An agent that cannot start is not an error: the prompt waits, and a
    // notice in the log says why.
    error: Schema.Union([ReadSessionError, SessionClosed])
  }),
  // Stop the running turn and drop the engineer's waiting prompts. Events
  // already accepted from the Coordinator stay queued and run after it. Log a
  // notice naming the prompts dropped.
  Rpc.make("CancelSession", {
    payload: { sessionId: SessionId },
    success: Schema.Void,
    error: Schema.Union([ReadSessionError, SessionClosed])
  }),
  // Closing again returns the original closed session.
  Rpc.make("CloseSession", {
    payload: { sessionId: SessionId },
    success: Session,
    error: ReadSessionError
  }),
  // Logged as a `session_info_update`. A closed session can be renamed too.
  Rpc.make("RenameSession", {
    payload: { sessionId: SessionId, title: DisplayName },
    success: Session,
    error: ReadSessionError
  }),
  Rpc.make("SetSessionConfig", {
    payload: { sessionId: SessionId, configId: ConfigId, value: Schema.NonEmptyString },
    success: Session,
    error: Schema.Union([ReadSessionError, SessionClosed, AgentError, InvalidConfigOption])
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
  // For clients from before `ResolvePermissionRequest`, which does the same.
  Rpc.make("AnswerPermissionRequest", {
    payload: { requestId: PermissionRequestId, outcome: PermissionOutcome },
    success: Schema.Void,
    error: AnswerError
  }),
  // Answers a request, once. `cursor` is that of its `permission_resolved`.
  Rpc.make("ResolvePermissionRequest", {
    payload: { requestId: PermissionRequestId, outcome: PermissionOutcome },
    success: Logged,
    error: AnswerError
  }),
  Rpc.make("ListPendingPermissionRequests", {
    payload: { sessionId: SessionId },
    success: Schema.Array(PermissionRequest),
    error: ReadSessionError
  }),
  Rpc.make("ResolveQuestionRequest", {
    payload: { requestId: QuestionRequestId, outcome: QuestionOutcome },
    success: Logged,
    error: Schema.Union([
      QuestionRequestNotFound,
      QuestionAlreadyAnswered,
      InvalidQuestionAnswer,
      StoreError
    ])
  }),
  Rpc.make("ListPendingQuestionRequests", {
    payload: { sessionId: SessionId },
    success: Schema.Struct({ requests: Schema.Array(QuestionRequest) }),
    error: ReadSessionError
  }),
  // Every session of this Agent Manager, for a list: each one as it is, then
  // `caught_up`, then each one again whenever its summary changes. One stream
  // for the whole list. A session's transcript still comes from its own feed.
  //
  // Resume with the cursor of `caught_up` and the highest revision seen since.
  // Without a cursor, or with one this Agent Manager cannot go on from, it
  // starts from the beginning and says so (`snapshot`).
  Rpc.make("SessionListUpdates", {
    payload: { after: Schema.optionalKey(SessionListCursor) },
    stream: true,
    success: SessionListUpdate,
    error: StoreError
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

const WorkflowError = Schema.Union([WorkflowRequestError, StoreError])
// What the engineer does with a workflow answers with the row as it is and the
// feed's position when it was read: once `WorkflowRunUpdates` has passed that,
// in the same store, a client has the row at least as new (workflows 0019).
const EnablementAnswer = Schema.Struct({
  enablement: WorkflowEnablement,
  position: WorkflowFeedPosition
})
const RunAnswer = Schema.Struct({ run: WorkflowRun, position: WorkflowFeedPosition })
const WorkflowRpcs = RpcGroup.make(
  Rpc.make("EnableWorkflow", {
    payload: EnableWorkflowInput,
    success: EnablementAnswer,
    error: WorkflowError
  }),
  Rpc.make("DisableWorkflow", {
    payload: { enablementId: EnablementId },
    success: EnablementAnswer,
    error: WorkflowError
  }),
  Rpc.make("ChooseWorkflowVersion", {
    payload: ChooseWorkflowVersionInput,
    success: EnablementAnswer,
    error: WorkflowError
  }),
  // In pages: `after` is the `next` of the page before.
  Rpc.make("ListWorkflowEnablements", {
    payload: {
      after: Schema.optionalKey(Schema.Natural),
      includeDisabled: Schema.optionalKey(Schema.Boolean)
    },
    success: WorkflowEnablementPage,
    error: StoreError
  }),
  Rpc.make("ListSoloWorkflowExportPins", {
    payload: { workstreamId: WorkstreamId, after: Schema.optionalKey(Schema.Natural) },
    success: Schema.Struct({
      pins: Schema.Array(WorkflowExportPin).check(Schema.isMaxLength(100)),
      next: Schema.optionalKey(Schema.Natural)
    }),
    error: StoreError
  }),
  Rpc.make("StartWorkflowRun", {
    payload: { enablementId: EnablementId, idempotencyKey: IdempotencyKey },
    success: RunAnswer,
    error: WorkflowError
  }),
  Rpc.make("CancelWorkflowRun", {
    payload: { runId: WorkflowRunId },
    success: RunAnswer,
    error: WorkflowError
  }),
  Rpc.make("SetForgeWriteToken", {
    payload: ForgeTokenInput,
    success: ForgeWriteAccount,
    error: Schema.Union([ForgeTokenRejected, StoreError])
  }),
  Rpc.make("RemoveForgeWriteToken", {
    payload: IntegrationKey,
    success: Schema.Struct({}),
    error: StoreError
  }),
  Rpc.make("ListForgeWriteTokens", {
    success: Schema.Struct({ accounts: Schema.Array(ForgeWriteAccount) })
  }),
  Rpc.make("GetWorkflowRun", {
    payload: { runId: WorkflowRunId, afterStepCursor: Schema.optionalKey(Schema.Natural) },
    success: Schema.Struct({
      run: WorkflowRun,
      steps: Schema.Array(WorkflowStepRun),
      cursor: Schema.Natural
    }),
    error: WorkflowError
  }),
  // Every run with its steps, newest first, in bounded pages: `after` is the
  // `next` of the page before. A client that follows the feed from the first
  // page's position misses nothing that changed while it read the others.
  Rpc.make("ListWorkflowRuns", {
    payload: { after: Schema.optionalKey(WorkflowRunPageCursor) },
    success: WorkflowRunPage,
    error: StoreError
  }),
  // What changed after a position, `caught_up`, then each change as it is made.
  // The Agent Manager keeps the latest changes only: from a position it cannot
  // go on from it sends `reset`. Without one it starts at the first change.
  Rpc.make("WorkflowRunUpdates", {
    payload: { after: Schema.optionalKey(WorkflowFeedPosition) },
    stream: true,
    success: WorkflowRunUpdate,
    error: StoreError
  })
)

/** Client ↔ Agent Manager over WebSocket (decision 0021). */
export const ClientManagerRpcs = HealthRpcs.merge(ProjectRpcs, SessionRpcs, WorkflowRpcs)
