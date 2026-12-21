import { useQueries, useQueryClient } from "@tanstack/react-query"
import { Outlet, useNavigate, useRouter } from "@tanstack/react-router"
import type { Project, SessionSummary } from "@kunkodo/protocol"
import { useEffect, useMemo, useState } from "react"
import { useApp, useStore, type AppClient } from "../../AppContext.tsx"
import type { AgentManagerStatus, HostConfig } from "../../HostConfig.ts"
import type { Store } from "@kunkodo/client"
import { useAppMemory } from "../../AppMemory.tsx"
import { agentStatusQuery } from "../../hooks/queries.ts"
import { recheckAgents, useRecheckOnFocus } from "../../hooks/useAgentStatus.ts"
import { useAgentManagerStatus, useConnectionProblem } from "../../hooks/useConnection.ts"
import { useProjects, useSessionSummaries } from "../../hooks/useLists.ts"
import { useInbox } from "../../hooks/useInbox.ts"
import { useNeedsInputAlerts } from "../../hooks/useNeedsInputAlerts.ts"
import { agentName, agentProblem, agents, describeProblem } from "../../lib/agents.ts"
import { describeError } from "../../lib/errors.ts"
import { connectionProblem, notConnected } from "../../lib/connection.ts"
import { cleanMemory } from "../../lib/memory.ts"
import type { InboxAlerts } from "../../lib/needsInput.ts"
import { groupSessions, sessionTitle } from "../../lib/sessions.ts"
import {
  useCoordinatorUnavailable,
  useWorkstreamProjects,
  useWorkstreams
} from "../../hooks/useWorkstreams.ts"
import { groupWorkstreams } from "../../lib/workstreams.ts"
import { ConnectionNotice } from "../connection/ConnectionNotice.tsx"
import { CoordinatorNotice } from "../connection/CoordinatorNotice.tsx"
import { ConnectionState } from "../connection/ConnectionState.tsx"
import { type AgentWarning, Sidebar, type SidebarWorkstreams } from "./Sidebar.tsx"
import { ShellLayout } from "./ShellLayout.tsx"

/**
 * A warning for each agent that cannot start sessions, Claude and Codex
 * alike, and a way to check again: the status is asked again on demand, and
 * each time the window comes back into focus for an agent that could not
 * start (`useRecheckOnFocus`).
 */
const useAgentWarnings = (live: boolean) => {
  const { client } = useApp()
  const queryClient = useQueryClient()
  useRecheckOnFocus(queryClient)
  const results = useQueries({ queries: agents.map((agent) => agentStatusQuery(client, agent)) })
  const warnings: Array<AgentWarning> = []
  agents.forEach((agent, index) => {
    const result = results[index]
    if (result?.data !== undefined) {
      const problem = agentProblem(result.data)
      if (problem !== undefined) warnings.push({ agent, message: describeProblem(agent, problem) })
    } else if (result?.error && live) {
      // While the connection is down, its own line says so.
      warnings.push({
        agent,
        message: `${agentName(agent)} could not be checked: ${describeError(result.error)}`
      })
    }
  })
  return {
    warnings,
    checking: results.some((result) => result.isFetching),
    checkAgain: () => void recheckAgents(queryClient)
  }
}

/** Forgets what the page kept for sessions as the list says they end (`cleanMemory`). */
const useMemoryCleanup = (sessions: ReadonlyArray<SessionSummary>) => {
  const memory = useAppMemory()
  useEffect(() => {
    if (memory !== undefined) cleanMemory(memory, sessions)
  }, [memory, sessions])
}

/**
 * Opens the session whose notice the engineer clicked (desktop only).
 */
const useOpenSessionFromNotices = () => {
  const { config } = useApp()
  const navigate = useNavigate()
  const onOpenSession = config.desktop?.onOpenSession
  useEffect(
    () =>
      onOpenSession?.((sessionId) => {
        void navigate({ to: "/sessions/$sessionId", params: { sessionId } })
      }),
    [onOpenSession, navigate]
  )
}

/**
 * After each navigation, focus goes to the new page's heading, so that a
 * screen reader announces it and the keyboard starts from there; or, when the
 * address names a place in the page that takes focus, such as an entry of a
 * workstream's log, to that place, brought into view. Not on the first page:
 * the window has just opened.
 */
const useFocusOnNavigation = () => {
  const router = useRouter()
  useEffect(
    () =>
      router.subscribe("onRendered", ({ fromLocation, toLocation, pathChanged }) => {
        if (fromLocation === undefined || !pathChanged) return
        const place =
          toLocation.hash === ""
            ? null
            : document.querySelector<HTMLElement>(`main [id="${CSS.escape(toLocation.hash)}"]`)
        if (place !== null && place.hasAttribute("tabindex")) {
          place.scrollIntoView({ block: "center" })
          place.focus({ preventScroll: true })
          return
        }
        document.querySelector<HTMLElement>("main h1")?.focus()
      }),
    [router]
  )
}

const noStatus: Store<AgentManagerStatus | undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {}
}

/**
 * The Coordinator's notice, from the main process's status (on the desktop)
 * and the page's connection, with Retry, and Start where the host can.
 */
function CoordinatorStatus({
  client,
  desktop
}: {
  readonly client: AppClient["coordinator"]
  readonly desktop: HostConfig["desktop"]
}) {
  const problem = connectionProblem(
    useStore(client.connection),
    useStore(desktop?.coordinator ?? noStatus),
    "coordinator"
  )
  return (
    <CoordinatorNotice
      problem={problem}
      onStart={desktop?.startCoordinator}
      onRetry={client.reconnect}
    />
  )
}

/**
 * The sidebar's workstreams, with the projects it can narrow them to: every
 * project a session can start in, and a removed one while a workstream
 * touches it.
 */
const useSidebarWorkstreams = (projects: ReadonlyArray<Project>): SidebarWorkstreams => {
  const { workstreams, ready } = useWorkstreams()
  const unavailable = useCoordinatorUnavailable()
  const touched = useWorkstreamProjects()
  const groups = useMemo(() => groupWorkstreams(workstreams), [workstreams])
  const offered = useMemo(
    () =>
      projects
        .filter((project) => project.removedAt === undefined || touched.byProject.has(project.id))
        .toSorted((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)),
    [projects, touched.byProject]
  )
  return {
    groups,
    ready,
    unavailable,
    byProject: { projects: offered, workstreams: touched.byProject, waiting: touched.waiting }
  }
}

/** Why the inbox's count may be out of date. */
const inboxStale = "The Workstream Coordinator's log is not live: the count is as last read."

/**
 * The inbox's count for the sidebar, and its items for the badge and the
 * notices, which name the session and workstream an item is from.
 */
const useInboxAlerts = (sessions: ReadonlyArray<SessionSummary>) => {
  const { decisions, count, entryStatus } = useInbox()
  const { workstreams } = useWorkstreams()
  const live = entryStatus === "live"
  const alerts = useMemo((): InboxAlerts => {
    const titles = new Map<string, string>(workstreams.map((row) => [row.id, row.title]))
    const names = new Map<string, string>(
      sessions.map((session) => [session.id, sessionTitle(session)])
    )
    return {
      // Announced once by the session's interval, which keeps its key when a check closes it.
      items: decisions.map((item) => ({ ...item, id: item.key })),
      live,
      from: ({ sessionId, workstreamId }) => {
        const session = names.get(sessionId)
        const workstream = titles.get(workstreamId)
        return session === undefined
          ? workstream
          : workstream === undefined
            ? session
            : `${session} in ${workstream}`
      }
    }
  }, [decisions, live, sessions, workstreams])
  return { alerts, sidebar: { count, stale: live ? undefined : inboxStale } }
}

/**
 * The root route: the sidebar, fed from the client's live lists, beside the
 * page. It also keeps the desktop's badge and notifications in step with the
 * session list and the inbox, whatever page is open.
 */
export function AppShell() {
  const { client, config } = useApp()
  const connection = useStore(client.connection)
  const list = useStore(client.listState).status
  const agentManager = useAgentManagerStatus()
  const problem = useConnectionProblem()
  const { sessions, ready: sessionsReady } = useSessionSummaries()
  const { projects, ready: projectsReady } = useProjects()
  const [showClosed, setShowClosed] = useState(false)
  const groups = useMemo(() => groupSessions(projects, sessions), [projects, sessions])
  const agentStatus = useAgentWarnings(connection.status === "live")
  const workstreams = useSidebarWorkstreams(projects)
  const inbox = useInboxAlerts(sessions)
  useNeedsInputAlerts(config.desktop, sessions, sessionsReady, projects, inbox.alerts)
  useMemoryCleanup(sessions)
  useOpenSessionFromNotices()
  useFocusOnNavigation()
  return (
    <ShellLayout
      notice={
        <>
          <ConnectionNotice
            problem={problem}
            onStart={config.desktop?.startAgentManager}
            onRetry={client.reconnect}
          />
          <CoordinatorStatus client={client.coordinator} desktop={config.desktop} />
        </>
      }
      sidebar={
        <Sidebar
          workstreams={workstreams}
          inbox={inbox.sidebar}
          groups={groups}
          ready={sessionsReady && projectsReady}
          showClosed={showClosed}
          onShowClosedChange={setShowClosed}
          agentWarnings={agentStatus.warnings}
          checkingAgents={agentStatus.checking}
          checkUnavailable={connection.status === "live" ? undefined : notConnected}
          onCheckAgents={agentStatus.checkAgain}
          footer={
            <ConnectionState connection={connection} list={list} agentManager={agentManager} />
          }
        />
      }
    >
      <Outlet />
    </ShellLayout>
  )
}
