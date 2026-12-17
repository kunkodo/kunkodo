import { useQueries } from "@tanstack/react-query"
import { Outlet, useNavigate, useRouter } from "@tanstack/react-router"
import { useEffect, useMemo, useState } from "react"
import { useApp, useStore } from "../../AppContext.tsx"
import type { AgentManagerStatus } from "../../HostConfig.ts"
import { agentStatusQuery } from "../../hooks/queries.ts"
import { useProjects, useSessionSummaries } from "../../hooks/useLists.ts"
import { useNeedsInputAlerts } from "../../hooks/useNeedsInputAlerts.ts"
import { agentName, agentProblem, agents, describeProblem } from "../../lib/agents.ts"
import { describeError } from "../../lib/errors.ts"
import { groupSessions } from "../../lib/sessions.ts"
import type { Store } from "@kunkodo/client"
import { ConnectionState } from "../connection/ConnectionState.tsx"
import { type AgentWarning, Sidebar } from "./Sidebar.tsx"
import { ShellLayout } from "./ShellLayout.tsx"

const noStatus: Store<AgentManagerStatus | undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {}
}

/** A warning for each agent that cannot start sessions, Claude and Codex alike. */
const useAgentWarnings = (live: boolean): ReadonlyArray<AgentWarning> => {
  const { client } = useApp()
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
  return warnings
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

/**
 * The root route: the sidebar, fed from the client's live lists, beside the
 * page. It also keeps the desktop's badge and notifications in step with the
 * session list, whatever page is open.
 */
export function AppShell() {
  const { client, config } = useApp()
  const connection = useStore(client.connection)
  const list = useStore(client.listState).status
  const agentManager = useStore(config.desktop?.agentManager ?? noStatus)
  const { sessions, ready: sessionsReady } = useSessionSummaries()
  const { projects, ready: projectsReady } = useProjects()
  const [showClosed, setShowClosed] = useState(false)
  const groups = useMemo(() => groupSessions(projects, sessions), [projects, sessions])
  const agentWarnings = useAgentWarnings(connection.status === "live")
  useNeedsInputAlerts(config.desktop, sessions, sessionsReady, projects)
  useOpenSessionFromNotices()
  useFocusOnNavigation()
  return (
    <ShellLayout
      sidebar={
        <Sidebar
          groups={groups}
          ready={sessionsReady && projectsReady}
          showClosed={showClosed}
          onShowClosedChange={setShowClosed}
          agentWarnings={agentWarnings}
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
