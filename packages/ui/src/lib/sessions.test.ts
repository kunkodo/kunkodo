import { describe, expect, it } from "vitest"
import { now, project, projectId, session } from "../test/fixtures.ts"
import {
  activeProjects,
  activityOf,
  groupSessions,
  needingInput,
  sessionTitle
} from "./sessions.ts"

describe("activityOf", () => {
  it("reads working, needs input and idle from the state", () => {
    expect(activityOf(session(1, { state: "running" }))).toBe("working")
    expect(activityOf(session(1, { state: "requires_action" }))).toBe("needs-input")
    expect(activityOf(session(1, { state: "idle" }))).toBe("idle")
  })

  it("needs input while a permission or a question waits, whatever the state", () => {
    expect(activityOf(session(1, { state: "running", pendingPermissions: 1 }))).toBe("needs-input")
    expect(activityOf(session(1, { state: "idle", pendingQuestions: 2 }))).toBe("needs-input")
  })

  it("takes a state it does not know for idle, and a closed session for closed", () => {
    expect(activityOf(session(1, { state: "hibernating" }))).toBe("idle")
    expect(activityOf(session(1, { state: "requires_action", closedAt: now }))).toBe("closed")
  })
})

describe("sessionTitle", () => {
  it("names an untitled session", () => {
    expect(sessionTitle({})).toBe("Untitled session")
    expect(sessionTitle(session(1))).toBe("Session 1")
  })
})

describe("groupSessions", () => {
  it("groups by project, by name, newest session first, closed apart", () => {
    const groups = groupSessions(
      [project(1, { name: "zeta" }), project(2, { name: "alpha" })],
      [
        session(1),
        session(2, { closedAt: now }),
        session(3),
        session(4, { projectId: projectId(2), agent: "codex" })
      ]
    )
    expect(groups.map((group) => group.project?.name)).toEqual(["alpha", "zeta"])
    expect(groups[1]!.open.map((s) => s.title)).toEqual(["Session 3", "Session 1"])
    expect(groups[1]!.closed.map((s) => s.title)).toEqual(["Session 2"])
    expect(groups[0]!.open.map((s) => s.agent)).toEqual(["codex"])
  })

  it("keeps a project without sessions, and a removed one only with sessions", () => {
    const groups = groupSessions(
      [
        project(1, { name: "empty" }),
        project(2, { name: "gone", removedAt: now }),
        project(3, { name: "gone-with-history", removedAt: now })
      ],
      [session(1, { projectId: projectId(3), closedAt: now })]
    )
    expect(groups.map((group) => group.project?.name)).toEqual(["empty", "gone-with-history"])
  })

  it("puts sessions of an unknown project last", () => {
    const groups = groupSessions([project(1)], [session(1, { projectId: projectId(9) })])
    expect(groups.map((group) => group.projectId)).toEqual([projectId(1), projectId(9)])
    expect(groups[1]!.project).toBeUndefined()
    expect(groups[1]!.open).toHaveLength(1)
  })
})

describe("activeProjects", () => {
  it("leaves out removed projects, and sorts by name", () => {
    expect(
      activeProjects([
        project(1, { name: "b" }),
        project(2, { name: "a" }),
        project(3, { name: "c", removedAt: now })
      ]).map((p) => p.name)
    ).toEqual(["a", "b"])
  })
})

describe("needingInput", () => {
  it("counts open sessions that need input, for both agents", () => {
    expect(
      needingInput([
        session(1, { state: "requires_action" }),
        session(2, { agent: "codex", pendingQuestions: 1 }),
        session(3, { state: "running" }),
        session(4, { state: "requires_action", closedAt: now })
      ]).map((s) => s.id)
    ).toHaveLength(2)
  })
})
