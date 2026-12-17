import type { Project, SessionSummary } from "@kunkodo/protocol"

/**
 * What the sidebar shows of a session: whether the agent is working, waits
 * for the engineer, or has nothing to do, or that the session is closed.
 */
export type Activity = "working" | "needs-input" | "idle" | "closed"

/**
 * A session needs input while its state says so, or while a permission or a
 * question waits for an answer: the counts come in the same summary, and are
 * the surer sign. A state the client does not know counts as idle.
 */
export const activityOf = (session: SessionSummary): Activity => {
  if (session.closedAt !== undefined) return "closed"
  if (
    session.state === "requires_action" ||
    session.pendingPermissions > 0 ||
    session.pendingQuestions > 0
  )
    return "needs-input"
  if (session.state === "running") return "working"
  return "idle"
}

export const activityLabel: Record<Activity, string> = {
  working: "Working",
  "needs-input": "Needs input",
  idle: "Idle",
  closed: "Closed"
}

/** What a session is called until it has a title. */
export const sessionTitle = (session: { readonly title?: string | undefined }): string =>
  session.title ?? "Untitled session"

/** One project in the sidebar, with its sessions, newest first. */
export interface ProjectGroup {
  /** Absent for sessions whose project the client has not read (yet). */
  readonly project: Project | undefined
  readonly projectId: string
  readonly open: ReadonlyArray<SessionSummary>
  readonly closed: ReadonlyArray<SessionSummary>
}

const newestFirst = (a: SessionSummary, b: SessionSummary) =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1)

/**
 * Groups sessions by project, in the order of the projects (by name), with
 * each project's open and closed sessions apart. A project that was removed
 * is left out unless it has sessions: those stay reachable. Sessions of a
 * project the client does not know come last, in a group of their own.
 */
export const groupSessions = (
  projects: ReadonlyArray<Project>,
  sessions: ReadonlyArray<SessionSummary>
): ReadonlyArray<ProjectGroup> => {
  const byProject = new Map<string, Array<SessionSummary>>()
  for (const session of sessions) {
    const list = byProject.get(session.projectId)
    if (list === undefined) byProject.set(session.projectId, [session])
    else list.push(session)
  }
  const group = (projectId: string, project: Project | undefined): ProjectGroup => {
    const list = (byProject.get(projectId) ?? []).toSorted(newestFirst)
    return {
      project,
      projectId,
      open: list.filter((session) => session.closedAt === undefined),
      closed: list.filter((session) => session.closedAt !== undefined)
    }
  }
  const known = projects
    .filter((project) => project.removedAt === undefined || byProject.has(project.id))
    .toSorted((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
    .map((project) => group(project.id, project))
  const ids = new Set<string>(projects.map((project) => project.id))
  const unknown = [...byProject.keys()]
    .filter((projectId) => !ids.has(projectId))
    .toSorted()
    .map((projectId) => group(projectId, undefined))
  return [...known, ...unknown]
}

/** The projects a session can be started in: those not removed, by name. */
export const activeProjects = (projects: ReadonlyArray<Project>): ReadonlyArray<Project> =>
  projects
    .filter((project) => project.removedAt === undefined)
    .toSorted((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))

/** The open sessions that need the engineer, of all projects. */
export const needingInput = (sessions: ReadonlyArray<SessionSummary>) =>
  sessions.filter((session) => activityOf(session) === "needs-input")
