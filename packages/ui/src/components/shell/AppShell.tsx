import { useQueries, useQueryClient } from "@tanstack/react-query"
import { Outlet, useNavigate, useRouter } from "@tanstack/react-router"
import type { SessionSummary } from "@kunkodo/protocol"
import { useEffect, useMemo, useState } from "react"
import { useApp, useStore, type AppClient } from "../../AppContext.tsx"
import type { AgentManagerStatus } from "../../HostConfig.ts"
import type { Store } from "@kunkodo/client"
import { useAppMemory } from "../../AppMemory.tsx"
import { agentStatusQuery } from "../../hooks/queries.ts"
import { recheckAgents, useRecheckOnFocus } from "../../hooks/useAgentStatus.ts"
import { useAgentManagerStatus, useConnectionProblem } from "../../hooks/useConnection.ts"
import { useProjects, useSessionSummaries } from "../../hooks/useLists.ts"
import { useNeedsInputAlerts } from "../../hooks/useNeedsInputAlerts.ts"
import { agentName, agentProblem, agents, describeProblem } from "../../lib/agents.ts"
import { describeError } from "../../lib/errors.ts"
import { notConnected } from "../../lib/connection.ts"
import { cleanMemory } from "../../lib/memory.ts"
import { groupSessions } from "../../lib/sessions.ts"
import { ConnectionNotice } from "../connection/ConnectionNotice.tsx"
import { ConnectionState } from "../connection/ConnectionState.tsx"
import { type AgentWarning, Sidebar } from "./Sidebar.tsx"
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
 * screen reader announces it and the keyboard starts from there. Not on the
 * first page: the window has just opened.
 */
const useFocusOnNavigation = () => {
  const router = useRouter()
  useEffect(
    () =>
      router.subscribe("onRendered", ({ fromLocation, pathChanged }) => {
        if (fromLocation === undefined || !pathChanged) return
        document.querySelector<HTMLElement>("main h1")?.focus()
      }),
    [router]
  )
}

function CoordinatorNotice({
  client,
  service
}: {
  readonly client: NonNullable<AppClient["coordinator"]>
  readonly service: Store<AgentManagerStatus>
}) {
  const connection = useStore(client.connection)
  const status = useStore(service)
  const problem =
    connection.status === "live"
      ? undefined
      : status.state === "failed"
        ? status.problem
        : status.state === "running" && connection.status !== "connecting"
          ? "The app is trying to reconnect."
          : undefined
  return (
    <div role="status" aria-label="Workstream Coordinator">
      {problem !== undefined && (
        <p className="border-b bg-muted px-4 py-2 text-sm">
          Workstream Coordinator unavailable. Sessions still work. {problem}
        </p>
      )}
    </div>
  )
}

/**
 * The root route: the sidebar, fed from the client's live lists, beside the
 * page. It also keeps the desktop's badge and notifications in step with the
 * session list, whatever page is open.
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
  useNeedsInputAlerts(config.desktop, sessions, sessionsReady, projects)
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
          {client.coordinator !== undefined && config.desktop?.coordinator !== undefined && (
            <CoordinatorNotice client={client.coordinator} service={config.desktop.coordinator} />
          )}
        </>
      }
      sidebar={
        <Sidebar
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
