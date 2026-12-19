import type { AgentKind, SessionSummary, Workstream } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { cn } from "cn"
import { FolderGit2, Layers, Plus, RefreshCw, Settings, TriangleAlert } from "lucide-react"
import { type ReactNode, useState } from "react"
import { agentName } from "../../lib/agents.ts"
import { activityOf, type ProjectGroup, sessionTitle } from "../../lib/sessions.ts"
import { type StageGroup, stageLabel } from "../../lib/workstreams.ts"
import { Button, buttonVariants } from "../ui/button.tsx"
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
  /** Why they cannot be read or changed now, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}

export interface SidebarProps {
  /** Absent where the host has no Workstream Coordinator. */
  readonly workstreams?: SidebarWorkstreams | undefined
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

function WorkstreamsSection({ groups, ready, unavailable }: SidebarWorkstreams) {
  const [showDone, setShowDone] = useState(false)
  const done = groups.find((group) => group.stage === "done")?.workstreams.length ?? 0
  const shown = groups.filter(
    (group) => group.workstreams.length > 0 && (showDone || group.stage !== "done")
  )
  const empty = groups.every((group) => group.workstreams.length === 0)
  return (
    <section aria-labelledby="sidebar-workstreams" className="flex flex-col gap-0.5">
      <div className="flex h-7 items-center gap-1.5 px-2">
        <Layers aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <h2
          id="sidebar-workstreams"
          className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground"
        >
          Workstreams
        </h2>
        <Link
          to="/workstreams/new"
          className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
          aria-label="New workstream"
        >
          <Plus />
        </Link>
      </div>
      {unavailable === undefined ? null : (
        // Short enough for the narrowest sidebar; the pages say the rest.
        <p className="px-3 pl-7 text-xs text-muted-foreground" title={unavailable}>
          Coordinator unavailable
        </p>
      )}
      {empty ? (
        unavailable === undefined ? (
          <p className="px-3 pl-7 text-xs text-muted-foreground">
            {ready ? "No workstreams yet" : "Loading workstreams…"}
          </p>
        ) : null
      ) : (
        shown.map(({ stage, workstreams }) => (
          <div key={stage} className="flex flex-col gap-px">
            <h3 className="px-3 pt-1 pl-7 text-[0.6875rem] text-muted-foreground">
              {stageLabel(stage)}
            </h3>
            <ul className="flex flex-col gap-px">
              {workstreams.map((workstream) => (
                <li key={workstream.id}>
                  <Link
                    to="/workstreams/$workstreamId"
                    params={{ workstreamId: workstream.id }}
                    className={cn(rowClass, "pl-7")}
                  >
                    <span className="min-w-0 flex-1 truncate">{workstream.title}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      {done === 0 ? null : (
        <Button
          variant="ghost"
          size="xs"
          className="ml-5 justify-start self-start text-muted-foreground"
          aria-pressed={showDone}
          onClick={() => setShowDone(!showDone)}
        >
          Show done ({done})
        </Button>
      )}
    </section>
  )
}

/**
 * The sidebar: the workstreams by stage, the projects and their sessions, each with what it is doing,
 * a way to start a session in each project, the pages, warnings about the
 * agents, and the connection at the foot. Closed sessions show on request.
 */
export function Sidebar({
  workstreams,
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
        {workstreams === undefined ? null : <WorkstreamsSection {...workstreams} />}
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
