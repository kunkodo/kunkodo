import type { SessionSummary } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { useProjects, useSessionSummaries } from "../hooks/useLists.ts"
import { agentName } from "../lib/agents.ts"
import { activeProjects, needingInput, sessionTitle } from "../lib/sessions.ts"
import { ActivityIcon } from "../components/shell/ActivityIcon.tsx"
import { Page } from "./Page.tsx"

export interface HomeViewProps {
  /** How many projects a session can be started in. */
  readonly projects: number
  /** The open sessions that need input. */
  readonly waiting: ReadonlyArray<SessionSummary>
  /** Whether both lists have been read: until then no project means nothing. */
  readonly ready: boolean
}

/** The start page: what waits for the engineer, or how to begin. */
export function HomeView({ projects, waiting, ready }: HomeViewProps) {
  if (!ready && projects === 0) return <Page title="Loading…" />
  if (projects === 0)
    return (
      <Page title="Welcome to Kunkodo" description="Register a project to start a session in it.">
        <p className="text-sm">
          <Link to="/projects" className="underline underline-offset-2">
            Register a project
          </Link>
        </p>
      </Page>
    )
  return (
    <Page
      title="Sessions"
      description="Choose a session in the sidebar, or start one with + beside its project."
    >
      {waiting.length === 0 ? (
        <p className="text-sm text-muted-foreground">No session needs your input.</p>
      ) : (
        <section aria-labelledby="needing-input" className="flex flex-col gap-2">
          <h2 id="needing-input" className="text-sm font-medium">
            Waiting for you
          </h2>
          <ul className="flex flex-col gap-1">
            {waiting.map((session) => (
              <li key={session.id}>
                <Link
                  to="/sessions/$sessionId"
                  params={{ sessionId: session.id }}
                  className="flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-muted"
                >
                  <ActivityIcon activity="needs-input" />
                  <span className="min-w-0 flex-1 truncate">{sessionTitle(session)}</span>
                  <span className="text-xs text-muted-foreground">{agentName(session.agent)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Page>
  )
}

export function HomePage() {
  const { projects, ready: projectsReady } = useProjects()
  const { sessions, ready: sessionsReady } = useSessionSummaries()
  return (
    <HomeView
      projects={activeProjects(projects).length}
      waiting={needingInput(sessions)}
      ready={projectsReady && sessionsReady}
    />
  )
}
