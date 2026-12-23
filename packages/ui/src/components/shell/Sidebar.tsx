import type {
  AgentKind,
  Project,
  ProjectId,
  SessionSummary,
  Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { cn } from "cn"
import {
  ChevronRight,
  FolderGit2,
  Inbox,
  Layers,
  Plus,
  RefreshCw,
  Settings,
  Workflow,
  TriangleAlert
} from "lucide-react"
import { type ReactNode, useId, useState } from "react"
import { useDraft } from "../../AppMemory.tsx"
import { agentName } from "../../lib/agents.ts"
import type { CoordinatorUnavailable } from "../../lib/connection.ts"
import { activityOf, type ProjectGroup, sessionTitle } from "../../lib/sessions.ts"
import { type StageGroup, stageLabel } from "../../lib/workstreams.ts"
import { Button, buttonVariants } from "../ui/button.tsx"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx"
import { ActivityIcon } from "./ActivityIcon.tsx"

export interface AgentWarning {
  readonly agent: AgentKind
  readonly message: string
}

/** The workstreams the sidebar lists, by stage (`groupWorkstreams`). */
export interface SidebarWorkstreams {
  readonly groups: ReadonlyArray<StageGroup<Pick<Workstream, "id" | "title">>>
  /** Whether the Coordinator's feed has caught up; until then an empty list means nothing. */
  readonly ready: boolean
  /**
   * Why they are shown as last read and cannot be changed: the Coordinator
   * not connected (0027).
   */
  readonly unavailable?: CoordinatorUnavailable | undefined
  /** What the project filter offers; absent, there is no filter. */
  readonly byProject?: SidebarProjectFilter | undefined
}

/** The projects the Workstreams section can be narrowed to, and which workstreams touch each. */
export interface SidebarProjectFilter {
  /** The projects offered, in the order shown. */
  readonly projects: ReadonlyArray<Pick<Project, "id" | "name">>
  /** The workstreams with a session in each project (`projectsOfWorkstreams`). */
  readonly workstreams: ReadonlyMap<ProjectId, ReadonlySet<WorkstreamId>>
  /** Why that may be incomplete now: a feed not caught up. */
  readonly waiting?: string | undefined
}

/** The inbox's count beside its entry (0017). */
export interface SidebarInbox {
  readonly count: number
  /** Why the count may be out of date: the Coordinator's log not live. */
  readonly stale?: string | undefined
}

export interface SidebarProps {
  readonly workstreams: SidebarWorkstreams
  /** Absent until the app knows it. */
  readonly inbox?: SidebarInbox | undefined
  readonly groups: ReadonlyArray<ProjectGroup>
  /** Whether the lists have been read once; until then an empty list means nothing. */
  readonly ready: boolean
  readonly showClosed: boolean
  readonly onShowClosedChange: (show: boolean) => void
  /** An agent whose CLI is missing, too old or not logged in, one line each. */
  readonly agentWarnings: ReadonlyArray<AgentWarning>
  /** Whether the agents' status is being asked for. */
  readonly checkingAgents?: boolean
  /** Why the status cannot be asked for now, such as no connection. */
  readonly checkUnavailable?: string | undefined
  /** Asks for the agents' status again, as after the engineer installed one. */
  readonly onCheckAgents?: () => void
  /** The connection's line, at the foot. */
  readonly footer: ReactNode
}

const rowClass =
  "flex h-7 items-center gap-2 rounded-md px-2 text-sm text-sidebar-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring aria-[current=page]:bg-sidebar-accent aria-[current=page]:font-medium"

function InboxLink({ inbox }: { readonly inbox: SidebarInbox | undefined }) {
  const count = inbox?.count ?? 0
  return (
    <Link to="/inbox" activeOptions={{ exact: true }} className={rowClass}>
      <Inbox aria-hidden className="size-3.5 text-muted-foreground" />
      <span className="flex-1">Inbox</span>
      {inbox === undefined || (count === 0 && inbox.stale === undefined) ? null : (
        <span
          className={cn(
            "ml-auto min-w-5 rounded-full px-1.5 text-center text-xs font-medium tabular-nums",
            inbox.stale === undefined
              ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
              : "bg-muted text-muted-foreground"
          )}
          title={inbox.stale}
        >
          {count}
          {inbox.stale === undefined ? null : "?"}
          <span className="sr-only">
            {` ${count === 1 ? "item" : "items"}`}
            {inbox.stale === undefined ? "" : `, may be out of date. ${inbox.stale}`}
          </span>
        </span>
      )}
    </Link>
  )
}

function SessionRow({ session }: { readonly session: SessionSummary }) {
  const activity = activityOf(session)
  return (
    <li>
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: session.id }}
        className={cn(rowClass, "pl-3")}
        data-activity={activity}
      >
        <ActivityIcon activity={activity} />
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            activity === "closed" && "text-muted-foreground"
          )}
        >
          {sessionTitle(session)}
        </span>
        {session.checker === undefined ? null : (
          <span className="shrink-0 rounded-sm border px-1 text-[0.65rem] leading-4 text-muted-foreground">
            Checker
          </span>
        )}
        <span className="shrink-0 text-xs text-muted-foreground">{agentName(session.agent)}</span>
      </Link>
    </li>
  )
}

function ProjectSection({
  group,
  showClosed
}: {
  readonly group: ProjectGroup
  readonly showClosed: boolean
}) {
  const { project } = group
  const name = project?.name ?? "Unknown project"
  const sessions = showClosed ? [...group.open, ...group.closed] : group.open
  const removed = project?.removedAt !== undefined
  const headingId = `project-${group.projectId}`
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-0.5">
      <div className="group/project flex h-7 items-center gap-1.5 px-2">
        <FolderGit2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <h2
          id={headingId}
          className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground"
          title={project?.path}
        >
          {name}
          {removed ? (
            <>
              {" "}
              <span className="font-normal">(removed)</span>
            </>
          ) : null}
        </h2>
        {project === undefined || removed ? null : (
          <Link
            to="/projects/$projectId/new"
            params={{ projectId: project.id }}
            className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
            aria-label={`New session in ${name}`}
          >
            <Plus />
          </Link>
        )}
      </div>
      {sessions.length === 0 ? (
        <p className="px-3 pl-7 text-xs text-muted-foreground">
          {group.closed.length > 0 && !showClosed ? "Only closed sessions" : "No sessions"}
        </p>
      ) : (
        <ul className="flex flex-col gap-px">
          {sessions.map((session) => (
            <SessionRow key={session.id} session={session} />
          ))}
        </ul>
      )}
    </section>
  )
}

const allProjects = "All projects"

function ProjectFilter({
  projects,
  value,
  onChange
}: {
  readonly projects: SidebarProjectFilter["projects"]
  readonly value: ProjectId | null
  readonly onChange: (value: ProjectId | null) => void
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => onChange(next as ProjectId | null)}
      items={[
        { value: null, label: allProjects },
        ...projects.map((project) => ({ value: project.id, label: project.name }))
      ]}
    >
      <SelectTrigger
        size="sm"
        aria-label="Workstreams in project"
        className="h-6 max-w-32 min-w-0 gap-1 border-0 px-1.5 text-xs text-muted-foreground hover:bg-sidebar-accent data-[size=sm]:h-6 dark:bg-transparent [&_svg:not([class*='size-'])]:size-3.5"
      >
        <SelectValue className="min-w-0 truncate" />
      </SelectTrigger>
      <SelectContent aria-label="Workstreams in project" alignItemWithTrigger={false} align="end">
        <SelectItem value={null}>{allProjects}</SelectItem>
        {projects.map((project) => (
          <SelectItem key={project.id} value={project.id}>
            {project.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function WorkstreamStageSection({
  stage,
  workstreams,
  stale
}: SidebarWorkstreams["groups"][number] & { readonly stale: boolean }) {
  const [expanded, setExpanded] = useDraft(`sidebar:workstreams:${stage}`, stage !== "done")
  const listId = useId()
  return (
    <div className="flex flex-col gap-px">
      <h3>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="group w-full justify-start gap-1.5 px-2 text-xs text-muted-foreground"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((open) => !open)}
        >
          <ChevronRight aria-hidden className="size-3 group-aria-expanded:rotate-90" />
          {stageLabel(stage)} ({workstreams.length})
        </Button>
      </h3>
      <ul id={listId} hidden={!expanded} className="space-y-px">
        {workstreams.map((workstream) => (
          <li key={workstream.id}>
            <Link
              to="/workstreams/$workstreamId"
              params={{ workstreamId: workstream.id }}
              className={cn(rowClass, "pl-7", stale && "text-muted-foreground")}
            >
              <span className="min-w-0 flex-1 truncate">{workstream.title}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

type FilterProject = SidebarProjectFilter["projects"][number]

function WorkstreamsSection({ groups, ready, unavailable, byProject }: SidebarWorkstreams) {
  // The engineer's choice, with the name it had: it stays until the engineer
  // changes it, even when its project leaves what is offered (removed, or out
  // of a list that is reloading), so it stays offered too, and with it All
  // projects. Never reset by a change of status.
  const [project, setProject] = useState<FilterProject | null>(null)
  const offered =
    byProject === undefined
      ? []
      : project === null || byProject.projects.some((candidate) => candidate.id === project.id)
        ? byProject.projects
        : [...byProject.projects, project]
  const chosen =
    byProject === undefined || project === null
      ? undefined
      : {
          name: offered.find((candidate) => candidate.id === project.id)?.name ?? project.name,
          touching: byProject.workstreams.get(project.id) ?? new Set<WorkstreamId>()
        }
  const filtered =
    chosen === undefined
      ? groups
      : groups.map((group) => ({
          ...group,
          workstreams: group.workstreams.filter((workstream) => chosen.touching.has(workstream.id))
        }))
  const shown = filtered.filter((group) => group.workstreams.length > 0)
  const empty = groups.every((group) => group.workstreams.length === 0)
  const noneInProject = !empty && filtered.every((group) => group.workstreams.length === 0)
  const waiting = chosen === undefined ? undefined : byProject?.waiting
  return (
    <section
      aria-labelledby="sidebar-workstreams"
      aria-describedby={unavailable === undefined ? undefined : "sidebar-workstreams-unavailable"}
      className="flex flex-col gap-0.5"
    >
      <div className="flex h-7 items-center gap-1.5 px-2">
        <Layers aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <h2
          id="sidebar-workstreams"
          className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground"
        >
          Workstreams
        </h2>
        {offered.length === 0 ? null : (
          <ProjectFilter
            projects={offered}
            value={project?.id ?? null}
            onChange={(id) => setProject(offered.find((candidate) => candidate.id === id) ?? null)}
          />
        )}
        <Link
          to="/workstreams/new"
          className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
          aria-label="New workstream"
        >
          <Plus />
        </Link>
      </div>
      {unavailable === undefined ? null : (
        // Short enough for the narrowest sidebar; the pages say the rest. The
        // list under it is what the cache last read, shown muted.
        <p
          id="sidebar-workstreams-unavailable"
          className="truncate px-3 pl-7 text-xs text-muted-foreground"
          title={unavailable.why}
        >
          {unavailable.line}
          <span className="sr-only">. {unavailable.why}</span>
        </p>
      )}
      {waiting === undefined || unavailable !== undefined ? null : (
        // A short list is not final while either feed catches up. While the
        // Coordinator is unavailable, the line above says the list is as
        // last read.
        <p className="px-3 pl-7 text-xs text-muted-foreground" title={waiting}>
          Still reading sessions…
        </p>
      )}
      {empty ? (
        unavailable === undefined ? (
          <p className="px-3 pl-7 text-xs text-muted-foreground">
            {ready ? "No workstreams yet" : "Loading workstreams…"}
          </p>
        ) : null
      ) : noneInProject && chosen !== undefined ? (
        waiting === undefined ? (
          <p className="truncate px-3 pl-7 text-xs text-muted-foreground">
            No workstreams in {chosen.name}
          </p>
        ) : null
      ) : (
        shown.map((group) => (
          <WorkstreamStageSection key={group.stage} {...group} stale={unavailable !== undefined} />
        ))
      )}
    </section>
  )
}

/**
 * The sidebar: the workstreams by stage, narrowed to one project on request,
 * the projects and their sessions, each with what it is doing,
 * a way to start a session in each project, the pages, warnings about the
 * agents, and the connection at the foot. Closed sessions show on request.
 */
export function Sidebar({
  workstreams,
  inbox,
  groups,
  ready,
  showClosed,
  onShowClosedChange,
  agentWarnings,
  checkingAgents = false,
  checkUnavailable,
  onCheckAgents,
  footer
}: SidebarProps) {
  const closed = groups.reduce((sum, group) => sum + group.closed.length, 0)
  // A removed project, or one the client does not know, has nothing to start
  // a session in: it shows only for its open sessions, or with closed ones.
  const shown = groups.filter(
    (group) =>
      showClosed ||
      group.open.length > 0 ||
      (group.project !== undefined && group.project.removedAt === undefined)
  )
  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <nav aria-label="Pages" className="flex flex-col gap-px p-2">
        {/* Home: what waits for the engineer. */}
        <Link
          to="/"
          activeOptions={{ exact: true }}
          className="w-fit rounded-md px-2 pb-1 text-sm font-semibold outline-none hover:underline focus-visible:ring-2 focus-visible:ring-sidebar-ring"
        >
          Kunkodo
        </Link>
        <InboxLink inbox={inbox} />
        <Link to="/workflows" className={rowClass}>
          <Workflow aria-hidden className="size-3.5 text-muted-foreground" />
          Workflows
        </Link>
        <Link to="/projects" activeOptions={{ exact: true }} className={rowClass}>
          <FolderGit2 aria-hidden className="size-3.5 text-muted-foreground" />
          Projects
        </Link>
        <Link to="/settings" activeOptions={{ exact: true }} className={rowClass}>
          <Settings aria-hidden className="size-3.5 text-muted-foreground" />
          Settings
        </Link>
      </nav>
      {agentWarnings.length === 0 ? null : (
        <div className="flex flex-col gap-1 px-2 pb-2">
          <ul aria-label="Agent warnings" className="flex flex-col gap-1">
            {agentWarnings.map(({ agent, message }) => (
              <li
                key={agent}
                className="flex gap-1.5 rounded-md border border-amber-500/40 px-2 py-1.5 text-xs"
              >
                <TriangleAlert
                  aria-hidden
                  className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-500"
                />
                <span>{message}</span>
              </li>
            ))}
          </ul>
          {onCheckAgents === undefined ? null : (
            <Button
              variant="outline"
              size="xs"
              className="self-start"
              disabled={checkingAgents || checkUnavailable !== undefined}
              focusableWhenDisabled
              title={checkUnavailable}
              onClick={onCheckAgents}
            >
              <RefreshCw aria-hidden />
              {checkingAgents ? "Checking…" : "Check again"}
            </Button>
          )}
        </div>
      )}
      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto border-t border-sidebar-border p-2"
        data-testid="session-sidebar"
      >
        <WorkstreamsSection {...workstreams} />
        {!ready && shown.length === 0 ? (
          <p className="px-2 text-xs text-muted-foreground">Loading sessions…</p>
        ) : shown.length === 0 ? (
          <div className="flex flex-col gap-1 px-2 text-xs text-muted-foreground">
            <p>No projects yet.</p>
            <Link to="/projects" className="text-foreground underline underline-offset-2">
              Register a project
            </Link>
          </div>
        ) : (
          shown.map((group) => (
            <ProjectSection key={group.projectId} group={group} showClosed={showClosed} />
          ))
        )}
      </div>
      <div className="flex flex-col gap-2 border-t border-sidebar-border p-2">
        {closed === 0 ? null : (
          <Button
            variant="ghost"
            size="xs"
            className="justify-start text-muted-foreground"
            aria-pressed={showClosed}
            onClick={() => onShowClosedChange(!showClosed)}
          >
            Show closed sessions ({closed})
          </Button>
        )}
        {footer}
      </div>
    </div>
  )
}
