import {
  AgentCliTooOld,
  AgentError,
  NotGitRepository,
  ProjectHasOpenSessions,
  StoreError
} from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { projectId } from "../test/fixtures.ts"
import { describeError } from "./errors.ts"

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
    ).toBe("Codex 0.1.0 is too old. Version 0.177.4 or later is needed.")
    expect(describeError(new AgentError({ agent: "claude", message: "It exited." }))).toBe(
      "It exited."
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
