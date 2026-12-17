import { describe, expect, it } from "vitest"
import { agentName, agentProblem, describeProblem } from "./agents.ts"

describe("agentName", () => {
  it("names both agents, and keeps the id of one it does not know", () => {
    expect(agentName("claude")).toBe("Claude")
    expect(agentName("codex")).toBe("Codex")
    expect(agentName("gemini")).toBe("gemini")
    expect(agentName("toString")).toBe("toString")
  })
})

describe("agentProblem", () => {
  it("finds a missing CLI", () => {
    const problem = agentProblem({ found: false, requiredVersion: "0.177.4", loggedIn: false })
    expect(problem).toEqual({ kind: "missing", requiredVersion: "0.177.4" })
    expect(describeProblem("codex", problem!)).toBe(
      "Codex is not installed. Version 0.177.4 or later is needed."
    )
  })

  it("finds a CLI that is too old before asking about the login", () => {
    const problem = agentProblem({
      found: true,
      path: "/usr/local/bin/claude",
      version: "2.1.1",
      requiredVersion: "2.1.326",
      loggedIn: false
    })
    expect(problem).toEqual({ kind: "too-old", version: "2.1.1", requiredVersion: "2.1.326" })
    expect(describeProblem("claude", problem!)).toBe(
      "Claude 2.1.1 is too old. Version 2.1.326 or later is needed."
    )
  })

  it("finds a missing login", () => {
    const problem = agentProblem({
      found: true,
      path: "/usr/local/bin/codex",
      version: "0.177.4",
      requiredVersion: "0.177.4",
      loggedIn: false
    })
    expect(problem).toEqual({ kind: "logged-out" })
    expect(describeProblem("codex", problem!)).toBe("Codex is not logged in.")
  })

  it("finds nothing wrong with a ready agent", () => {
    expect(
      agentProblem({
        found: true,
        path: "/usr/local/bin/claude",
        version: "2.1.326",
        requiredVersion: "2.1.326",
        loggedIn: true,
        plan: "max"
      })
    ).toBeUndefined()
  })
})
