import { type AttachmentRow, type WorkstreamAction, withPendingMembership } from "@kunkodo/client"
import type { Project, ProjectId, SessionId, SessionSummary, WorkstreamId } from "@kunkodo/protocol"

/** A session in a workstream, as the page shows it. */
export interface Membership {
  readonly sessionId: SessionId
  readonly workstreamId: WorkstreamId
}

/** A project a workstream touches: one of its sessions, open or closed, is in it. */
export interface TouchedProject {
  readonly projectId: ProjectId
  /** Undefined while the Agent Manager's list of projects does not have it. */
  readonly project: Project | undefined
  /** How many of the workstream's sessions are in it. */
  readonly sessions: number
}

/** The projects a workstream touches, derived from the sessions in it. */
export interface WorkstreamProjects {
  /** By name; projects not known yet last, by id. */
  readonly projects: ReadonlyArray<TouchedProject>
  /**
   * Sessions in the workstream that the Agent Manager's list does not have,
   * such as one on another machine: their project is not known.
   */
  readonly unplaced: ReadonlyArray<SessionId>
}

/** Both directions of the derived mapping. */
export interface ProjectMap {
  readonly byWorkstream: ReadonlyMap<WorkstreamId, WorkstreamProjects>
  /** The workstreams that touch each project, by project id. */
  readonly byProject: ReadonlyMap<ProjectId, ReadonlySet<WorkstreamId>>
}

/** Why what is derived may be incomplete: the Coordinator's sessions not caught up. */
export const projectsWaitingForCoordinator =
  "The Workstream Coordinator's record of sessions has not caught up, so this may be incomplete."

/**
 * Why what is derived may be out of date: the Coordinator unavailable, so its
 * record of sessions is what was last read (0027).
 */
export const projectsAsLastRead =
  "As last read: the Workstream Coordinator is unavailable, so this may be out of date."

/** Why what is derived may be incomplete: the Agent Manager's list not caught up. */
export const projectsWaitingForAgentManager =
  "The Agent Manager's list of sessions has not caught up, so this may be incomplete."

export const noProjects: WorkstreamProjects = { projects: [], unplaced: [] }

/**
 * Every session's workstream from the Coordinator's attachments, with the
 * engineer's pending attach, move or detach shown over it, as the workstream
 * page lists its sessions.
 */
export const membershipsWithPending = (
  rows: ReadonlyArray<AttachmentRow>,
  pending: readonly WorkstreamAction[]
): ReadonlyArray<Membership> => {
  const byId = new Map(rows.map((row) => [row.sessionId, row.attachment]))
  for (const { type, input } of pending)
    if (type === "attach") byId.set(input.sessionId, byId.get(input.sessionId) ?? null)
  const memberships: Membership[] = []
  for (const [sessionId, attachment] of byId) {
    const workstreamId = withPendingMembership(sessionId, attachment, pending)
    if (workstreamId != null) memberships.push({ sessionId, workstreamId })
  }
  return memberships
}

const byName = (left: TouchedProject, right: TouchedProject) => {
  if (left.project === undefined || right.project === undefined)
    return (
      Number(left.project === undefined) - Number(right.project === undefined) ||
      left.projectId.localeCompare(right.projectId)
    )
  return (
    left.project.name.localeCompare(right.project.name) ||
    left.projectId.localeCompare(right.projectId)
  )
}

/**
 * Which projects each workstream touches, and which workstreams touch each
 * project: a session's project, from the Agent Manager, for every session in
 * a workstream, from the Coordinator. Nothing is stored. Closed sessions
 * count, since the project was still touched. A session the Agent Manager
 * does not list stays as such (`unplaced`), and a project it does not list is
 * kept by its id. Whether either feed has caught up is the caller's to say.
 */
export const projectsOfWorkstreams = (
  memberships: Iterable<Membership>,
  sessions: ReadonlyArray<SessionSummary>,
  projects: ReadonlyArray<Project>
): ProjectMap => {
  const sessionById = new Map(sessions.map((session) => [session.id, session]))
  const projectById = new Map(projects.map((project) => [project.id, project]))
  const counts = new Map<WorkstreamId, Map<ProjectId, number>>()
  const unplaced = new Map<WorkstreamId, SessionId[]>()
  const byProject = new Map<ProjectId, Set<WorkstreamId>>()
  for (const { sessionId, workstreamId } of memberships) {
    const session = sessionById.get(sessionId)
    if (session === undefined) {
      unplaced.set(workstreamId, [...(unplaced.get(workstreamId) ?? []), sessionId])
      if (!counts.has(workstreamId)) counts.set(workstreamId, new Map())
      continue
    }
    const perProject = counts.get(workstreamId) ?? new Map<ProjectId, number>()
    counts.set(workstreamId, perProject)
    perProject.set(session.projectId, (perProject.get(session.projectId) ?? 0) + 1)
    const touching = byProject.get(session.projectId) ?? new Set<WorkstreamId>()
    byProject.set(session.projectId, touching)
    touching.add(workstreamId)
  }
  const byWorkstream = new Map<WorkstreamId, WorkstreamProjects>()
  for (const [workstreamId, perProject] of counts)
    byWorkstream.set(workstreamId, {
      projects: [...perProject]
        .map(([projectId, count]) => ({
          projectId,
          project: projectById.get(projectId),
          sessions: count
        }))
        .toSorted(byName),
      unplaced: (unplaced.get(workstreamId) ?? []).toSorted()
    })
  return { byWorkstream, byProject }
}
