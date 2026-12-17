import type { Project, SessionSummary } from "@kunkodo/protocol"
import { useParams } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { ActivityIcon } from "../components/shell/ActivityIcon.tsx"
import { useProjects, useSessionSummaries } from "../hooks/useLists.ts"
import { agentName } from "../lib/agents.ts"
import { activityLabel, activityOf, sessionTitle } from "../lib/sessions.ts"
import { usePageTitle } from "../hooks/usePageTitle.ts"
import { Page } from "./Page.tsx"

export interface SessionViewProps {
  /** Absent when the list has no such session. */
  readonly session: SessionSummary | undefined
  readonly project: Project | undefined
  /** Whether the list has been read, so that a missing session is really missing. */
  readonly ready: boolean
}

/**
 * A session's page. The header is a slot that the chat fills with the agent,
 * model, mode, checkout and state, and the conversation goes below it; for now
 * both show only what the list knows.
 */
export function SessionView({ session, project, ready }: SessionViewProps) {
  const shown = session === undefined ? (ready ? "missing" : "loading") : "session"
  return (
    <div data-session-page={shown} className="contents">
      {session !== undefined ? (
        <SessionShown session={session} project={project} />
      ) : ready ? (
        <Page title="No such session" description="The Agent Manager has no session by this id." />
      ) : (
        <Page title="Loading the session…" />
      )}
    </div>
  )
}

function SessionShown({
  session,
  project
}: {
  readonly session: SessionSummary
  readonly project: Project | undefined
}) {
  usePageTitle(sessionTitle(session))
  const activity = activityOf(session)
  return (
    <div className="flex h-full flex-col">
      <header
        data-slot="session-header"
        className="flex h-11 shrink-0 items-center gap-2 border-b px-4"
      >
        <ActivityIcon activity={activity} />
        <h1 tabIndex={-1} className="min-w-0 truncate text-sm font-medium outline-none">
          {sessionTitle(session)}
        </h1>
        <span className="text-xs text-muted-foreground">
          {agentName(session.agent)}
          {project === undefined ? "" : ` · ${project.name}`} · {activityLabel[activity]}
        </span>
      </header>
      <section
        data-slot="session-chat"
        aria-label="Conversation"
        className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground"
      >
        The conversation will show here.
      </section>
    </div>
  )
}

/**
 * How long a session the list does not have yet is shown as loading, before it
 * counts as missing. Creating a session navigates to it as soon as the Agent
 * Manager answers, and the list feed brings its row a moment later.
 */
export const missingAfterMs = 5_000

export function SessionPage() {
  const { sessionId } = useParams({ from: "/sessions/$sessionId" })
  const { sessions, ready } = useSessionSummaries()
  const { projects } = useProjects()
  const session = sessions.find((candidate) => candidate.id === sessionId)
  const project = projects.find((candidate) => candidate.id === session?.projectId)
  // The id whose grace has run out: a session missing that long is missing.
  const [waitedFor, setWaitedFor] = useState<string | undefined>(undefined)
  useEffect(() => {
    const timer = setTimeout(() => setWaitedFor(sessionId), missingAfterMs)
    return () => clearTimeout(timer)
  }, [sessionId])
  const certain = ready && waitedFor === sessionId
  const shown = session === undefined ? (certain ? "missing" : "loading") : "session"
  // The heading is replaced when the page goes from loading to the session.
  // Keep the keyboard on the page's heading rather than losing it to the body.
  useEffect(() => {
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    document.querySelector<HTMLElement>(`[data-session-page="${shown}"] h1`)?.focus()
  }, [shown])
  return <SessionView session={session} project={project} ready={certain} />
}
