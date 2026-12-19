import type { AttachmentRow, WorkstreamAction } from "@kunkodo/client"
import { describe, expect, it } from "vitest"
import { workstreamId } from "../test/fakeCoordinator.ts"
import { now, project, projectId, session, sessionId } from "../test/fixtures.ts"
import { membershipsWithPending, projectsOfWorkstreams } from "./workstreamProjects.ts"

const row = (n: number, workstream: number | null): AttachmentRow => ({
  sessionId: sessionId(n),
  cursor: n,
  attachment:
    workstream === null
      ? null
      : { sessionId: sessionId(n), workstreamId: workstreamId(workstream), attachedAt: now }
})

const member = (n: number, workstream: number) => ({
  sessionId: sessionId(n),
  workstreamId: workstreamId(workstream)
})

describe("projectsOfWorkstreams", () => {
  const projects = [project(1, { name: "kunkodo" }), project(2, { name: "api" })]

  it("lists each workstream's projects by name, counting closed sessions", () => {
    const { byWorkstream, byProject } = projectsOfWorkstreams(
      [member(1, 1), member(2, 1), member(3, 1), member(4, 2)],
      [
        session(1),
        session(2, { closedAt: now }),
        session(3, { projectId: projectId(2) }),
        session(4)
      ],
      projects
    )
    expect(
      byWorkstream.get(workstreamId(1))?.projects.map((p) => [p.project?.name, p.sessions])
    ).toEqual([
      ["api", 1],
      ["kunkodo", 2]
    ])
    expect([...(byProject.get(projectId(1)) ?? [])]).toEqual([workstreamId(1), workstreamId(2)])
    expect([...(byProject.get(projectId(2)) ?? [])]).toEqual([workstreamId(1)])
  })

  it("keeps a project the list does not have by its id, last", () => {
    const { byWorkstream, byProject } = projectsOfWorkstreams(
      [member(1, 1), member(2, 1)],
      [session(1, { projectId: projectId(9) }), session(2)],
      projects
    )
    expect(byWorkstream.get(workstreamId(1))?.projects).toEqual([
      { projectId: projectId(1), project: projects[0], sessions: 1 },
      { projectId: projectId(9), project: undefined, sessions: 1 }
    ])
    expect(byProject.has(projectId(9))).toBe(true)
  })

  it("keeps a session the Agent Manager does not list as unplaced, not dropped", () => {
    const { byWorkstream, byProject } = projectsOfWorkstreams([member(7, 1)], [], projects)
    expect(byWorkstream.get(workstreamId(1))).toEqual({ projects: [], unplaced: [sessionId(7)] })
    expect(byProject.size).toBe(0)
  })

  it("has nothing for a workstream with no sessions, or a project none touches", () => {
    const { byWorkstream, byProject } = projectsOfWorkstreams([], [session(1)], projects)
    expect(byWorkstream.has(workstreamId(1))).toBe(false)
    expect(byProject.has(projectId(1))).toBe(false)
  })
})

describe("membershipsWithPending", () => {
  it("shows the engineer's pending attach, move and detach over the attachments", () => {
    const pending: readonly WorkstreamAction[] = [
      {
        type: "attach",
        input: { sessionId: sessionId(2), workstreamId: workstreamId(3), idempotencyKey: "a" }
      },
      {
        type: "attach",
        input: { sessionId: sessionId(4), workstreamId: workstreamId(1), idempotencyKey: "b" }
      },
      { type: "detach", input: { sessionId: sessionId(1), idempotencyKey: "c" } }
    ]
    expect(membershipsWithPending([row(1, 1), row(2, 1), row(3, null)], pending)).toEqual([
      member(2, 3),
      member(4, 1)
    ])
  })
})
