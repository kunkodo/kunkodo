import { describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { assertRejected, assertRoundTrip } from "./test/SchemaAssertions.ts"
import { PermissionRequestId, QuestionRequestId, ProjectId, SessionId } from "./Ids.ts"
import {
  AgentCliMissing,
  AgentCliTooOld,
  AgentError,
  AgentNotLoggedIn,
  GitError,
  InvalidConfigOption,
  InvalidPermissionOption,
  QuestionRequestNotFound,
  QuestionAlreadyAnswered,
  InvalidQuestionAnswer,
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

const projectId = ProjectId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const sessionId = SessionId.make("01a27717-87aa-77b9-b018-a0168c7e899e")
const requestId = PermissionRequestId.make("01a27717-87aa-78f6-b04f-0728457e899e")
const question = { requestId: QuestionRequestId.make("01a27717-87aa-78f6-b04f-0728457e899e") }
const Errors = Schema.Union([
  ProjectNotFound,
  ProjectAlreadyRegistered,
  NotGitRepository,
  ProjectHasOpenSessions,
  SessionNotFound,
  SessionClosed,
  SessionHasNoWorktree,
  SessionNotClosed,
  PermissionRequestNotFound,
  PermissionAlreadyAnswered,
  InvalidPermissionOption,
  QuestionRequestNotFound,
  QuestionAlreadyAnswered,
  InvalidQuestionAnswer,
  AgentCliMissing,
  AgentCliTooOld,
  GitError,
  InvalidConfigOption,
  WorktreeHasUncommittedChanges,
  WorktreeError,
  AgentError,
  AgentNotLoggedIn,
  StoreError
])

describe("Agent Manager errors", () => {
  it.effect.each([
    new ProjectAlreadyRegistered({ path: "/repo", projectId }),
    new ProjectNotFound({ projectId }),
    new NotGitRepository({ path: "/repo" }),
    new ProjectHasOpenSessions({ projectId }),
    new SessionNotFound({ sessionId }),
    new SessionNotClosed({ sessionId }),
    new SessionHasNoWorktree({ sessionId }),
    new SessionClosed({ sessionId }),
    new QuestionRequestNotFound(question),
    new QuestionAlreadyAnswered(question),
    new InvalidQuestionAnswer(question),
    new PermissionRequestNotFound({ requestId }),
    new PermissionAlreadyAnswered({ requestId }),
    new InvalidPermissionOption({ requestId, optionId: "invalid" }),
    new AgentCliMissing({ agent: "claude", requiredVersion: "2.1.326" }),
    new AgentCliTooOld({ agent: "codex", foundVersion: "0.177.3", requiredVersion: "0.177.4" }),
    new GitError({ message: "Cannot probe repository" }),
    new InvalidConfigOption({ configId: "mode", value: "unsupported" }),
    new WorktreeHasUncommittedChanges({ sessionId, path: "/tree" }),
    new WorktreeError({ message: "Cannot create worktree" }),
    new AgentNotLoggedIn({ agent: "claude" }),
    new AgentError({ agent: "claude", message: "Login required" }),
    new StoreError({ message: "Cannot save session" })
  ])("round-trips $_tag", (error) => assertRoundTrip(Errors, error))

  it.effect("requires both versions when an agent is too old", () =>
    assertRejected(Errors, { _tag: "AgentCliTooOld", agent: "codex", requiredVersion: "0.177.4" })
  )
})
