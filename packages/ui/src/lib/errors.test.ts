import {
  AgentCliTooOld,
  AgentError,
  InvalidConfigOption,
  NotGitRepository,
  ProjectHasOpenSessions,
  StoreError
} from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { claudeOptions, projectId } from "../test/fixtures.ts"
import { describeError } from "./errors.ts"
import { configValueName } from "./options.ts"

describe("describeError", () => {
  it("says what the Agent Manager refused", () => {
    expect(describeError(new ProjectHasOpenSessions({ projectId: projectId(1) }))).toBe(
      "The project has open sessions. Close them first."
    )
    expect(describeError(new NotGitRepository({ path: "/tmp/notes" }))).toBe(
      "/tmp/notes is not a git repository."
    )
    expect(
      describeError(
        new AgentCliTooOld({ agent: "codex", foundVersion: "0.1.0", requiredVersion: "0.177.4" })
      )
    ).toBe("Codex 0.1.0 is too old. Update it to version 0.177.4 or later, then check again.")
    expect(describeError(new AgentError({ agent: "claude", message: "It exited." }))).toBe(
      "It exited."
    )
  })

  it("names a refused mode or model where the page knows its name", () => {
    const refused = new InvalidConfigOption({ configId: "mode", value: "acceptEdits" })
    expect(describeError(refused)).toBe('The agent does not accept the mode "acceptEdits".')
    expect(describeError(refused, configValueName(claudeOptions))).toBe(
      'The agent does not accept the mode "Accept edits".'
    )
  })

  it("keeps a store's message to itself", () => {
    expect(describeError(new StoreError({ message: "SQLITE_BUSY at /secret/path" }))).toBe(
      "The Agent Manager could not read or write its data."
    )
  })

  it("says so when it cannot be reached, and stays vague about anything else", () => {
    expect(describeError({ _tag: "RpcClientError", reason: "closed" })).toMatch(/cannot be reached/)
    expect(describeError(new Error("boom"))).toBe("Something went wrong. Try again.")
    expect(describeError(undefined)).toBe("Something went wrong. Try again.")
  })
})

describe("session and request failures", () => {
  it.each([
    ["SessionNotFound", "The session no longer exists."],
    ["SessionClosed", "The session is closed."],
    ["SessionNotClosed", "Close the session before removing its worktree."],
    ["SessionHasNoWorktree", "The session has no worktree to remove."],
    [
      "WorktreeHasUncommittedChanges",
      "The worktree at /tmp/review has uncommitted or untracked files. Save or remove them before trying again."
    ],
    ["PermissionAlreadyAnswered", "This request was already answered."],
    ["QuestionAlreadyAnswered", "This request was already answered."],
    ["PermissionRequestNotFound", "The request is no longer available."],
    ["QuestionRequestNotFound", "The request is no longer available."],
    [
      "InvalidQuestionAnswer",
      "The agent declined these answers. Check each question and try again."
    ],
    ["FeedUnavailable", "The transcript is unavailable. Reopen the session before trying again."],
    ["CommitFailed", "The transcript is unavailable. Reopen the session before trying again."]
  ])("describes %s", (_tag, message) => {
    expect(describeError({ _tag, path: "/tmp/review" })).toBe(message)
  })
})
