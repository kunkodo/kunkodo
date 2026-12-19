import { describe, expect, it } from "vitest"
import { connectionProblem, connectionWords } from "./connection.ts"

describe("connectionProblem", () => {
  it("says nothing while connected", () => {
    expect(connectionProblem({ status: "live" }, { state: "running", version: "0.1.0" })).toBe(
      undefined
    )
  })

  it("says what to do when the engineer stopped the Agent Manager", () => {
    const problem = connectionProblem({ status: "unproven", step: "token" }, { state: "stopped" })
    expect(problem?.title).toBe("The Agent Manager is stopped.")
    expect(problem?.detail).toContain("Start Agent Manager in the app's menu")
    expect(problem?.action).toBe("start")
  })

  it("passes on why the main process has none, before the connection's own state", () => {
    expect(
      connectionProblem({ status: "retrying" }, { state: "failed", problem: "Port 7420 is taken." })
    ).toEqual({
      title: "The Agent Manager is not running.",
      detail: "Port 7420 is taken.",
      bad: true,
      action: "start"
    })
  })

  it("offers to try again on a dropped connection, and nothing while one is on its way", () => {
    expect(connectionProblem({ status: "retrying" }, undefined)?.action).toBe("retry")
    expect(
      connectionProblem(
        { status: "unproven", step: "listener" },
        { state: "running", version: "1" }
      )?.action
    ).toBe("retry")
    expect(connectionProblem({ status: "connecting" }, undefined)?.action).toBeUndefined()
    expect(connectionProblem({ status: "retrying" }, { state: "starting" })?.action).toBeUndefined()
  })

  it("says in plain words what a connection that is not live means", () => {
    expect(connectionProblem({ status: "connecting" }, undefined)?.title).toBe(
      "Connecting to the Agent Manager…"
    )
    expect(connectionProblem({ status: "retrying" }, undefined)?.title).toBe(
      "The Agent Manager does not answer."
    )
    expect(
      connectionProblem({ status: "unproven", step: "listener" }, undefined)?.detail
    ).not.toMatch(/listener|unproven/)
  })
})

describe("connectionWords", () => {
  it("has no jargon", () => {
    expect(connectionWords({ status: "live" })).toBe("Connected")
    expect(connectionWords({ status: "unproven", step: "listener" })).toBe("Cannot connect")
  })
})
