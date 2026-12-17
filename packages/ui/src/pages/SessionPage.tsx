import type { PendingAction, TranscriptEntry } from "@kunkodo/client"
import type {
  PermissionOutcome,
  Project,
  QuestionOutcome,
  Session,
  SessionSummary
} from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useQuery } from "@tanstack/react-query"
import { useParams } from "@tanstack/react-router"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { useApp, useStore } from "../AppContext.tsx"
import { Composer } from "../components/session/Composer.tsx"
import { SessionHeader } from "../components/session/SessionHeader.tsx"
import { TranscriptView } from "../components/session/TranscriptView.tsx"
import { Button } from "../components/ui/button.tsx"
import { agentOptionsQuery } from "../hooks/queries.ts"
import { useProjects, useSessionSummaries } from "../hooks/useLists.ts"
import { usePageTitle } from "../hooks/usePageTitle.ts"
import { describeError } from "../lib/errors.ts"
import { activityOf, sessionTitle } from "../lib/sessions.ts"
import { transcriptItems, type AnswerFeedback } from "../lib/transcript.ts"
import { Page } from "./Page.tsx"

const empty: readonly TranscriptEntry[] = []

export function SessionView({
  children,
  ready
}: {
  readonly children?: ReactNode
  readonly ready: boolean
}) {
  const shown = children ? "session" : ready ? "missing" : "loading"
  return (
    <div data-session-page={shown} className="contents">
      {children ??
        (ready ? (
          <Page
            title="No such session"
            description="The Agent Manager has no session by this id."
          />
        ) : (
          <Page title="Loading the session…" />
        ))}
    </div>
  )
}

function SessionChat({
  session,
  project
}: {
  readonly session: SessionSummary
  readonly project: Project | undefined
}) {
  const { client } = useApp()
  const chat = client.session(session.id)
  const { data, isReady } = useLiveQuery(chat.entries)
  const { position, status } = useStore(chat.progress)
  const pending = useStore(chat.pending)
  const transcript = position.status
  const [response, setResponse] = useState<Session>()
  const [optionsRequested, setOptionsRequested] = useState(false)
  const [feedback, setFeedback] = useState<Record<string, AnswerFeedback>>({})
  const [reloadError, setReloadError] = useState<string>()
  const [reloading, setReloading] = useState(false)
  const options = useQuery({
    ...agentOptionsQuery(client, session.agent),
    enabled: optionsRequested
  })
  const applied =
    response && response.headCursor > session.headCursor ? { ...session, ...response } : session
  const stamped = position.cursor > applied.headCursor
  const header: SessionSummary = stamped
    ? {
        ...applied,
        ...(transcript.title === undefined ? {} : { title: transcript.title }),
        config: transcript.config ?? applied.config,
        state: transcript.state ?? applied.state,
        ...(transcript.closedAt === undefined ? {} : { closedAt: transcript.closedAt }),
        checkout: transcript.checkout ?? applied.checkout
      }
    : applied
  usePageTitle(sessionTitle(header))
  const items = useMemo(
    () => transcriptItems(data ?? empty, position.inFlight, pending),
    [data, position.inFlight, pending]
  )
  const flowing = useMemo(() => {
    const ids = new Set(position.inFlight.map((entry) => entry.id))
    for (const entry of data ?? empty) ids.delete(entry.id)
    return ids
  }, [data, position.inFlight])
  const unavailable = status === "failed" || status === "missing" || status === "stopped"
  const closed = header.closedAt !== undefined
  const activity = activityOf(header)
  const { usage } = transcript
  const waiting = !closed && (transcript.waitingPrompts?.length ?? 0) > 0

  async function reload() {
    if (reloading) return
    setReloading(true)
    setReloadError(undefined)
    try {
      await chat.entries.reload()
    } catch (error) {
      setReloadError(describeError(error))
    } finally {
      setReloading(false)
    }
  }

  async function answer(
    id: string,
    action: PendingAction,
    send: () => Promise<{ confirmation: "confirmed" | "sent-but-unconfirmed" }>
  ) {
    setFeedback((before) => ({ ...before, [id]: { status: "sending", action } }))
    try {
      const { confirmation } = await send()
      setFeedback((before) => {
        if (confirmation === "sent-but-unconfirmed")
          return { ...before, [id]: { status: confirmation, action } }
        const next = { ...before }
        delete next[id]
        return next
      })
    } catch (error) {
      setFeedback((before) => ({
        ...before,
        [id]: { status: "failed", message: describeError(error) }
      }))
    }
  }

  function permission(
    entry: Extract<TranscriptEntry, { type: "permission" }>,
    outcome: PermissionOutcome
  ) {
    const input = { requestId: entry.request.id, outcome }
    return answer(entry.id, { type: "permission", input, timestamp: Date.now() }, () =>
      chat.resolvePermission(input)
    )
  }

  function question(
    entry: Extract<TranscriptEntry, { type: "question" }>,
    outcome: QuestionOutcome
  ) {
    const input = { requestId: entry.request.id, outcome }
    return answer(entry.id, { type: "question", input, timestamp: Date.now() }, () =>
      chat.resolveQuestion(input)
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SessionHeader
        session={header}
        project={project}
        options={options.data}
        optionsError={options.error ?? undefined}
        onOptions={() => {
          if (optionsRequested && options.isError) void options.refetch()
          setOptionsRequested(true)
        }}
        onRename={async (title) =>
          setResponse(await client.renameSession({ sessionId: session.id, title }))
        }
        onConfig={async (configId, value) =>
          setResponse(await client.setSessionConfig({ sessionId: session.id, configId, value }))
        }
        onClose={async () => setResponse(await client.closeSession({ sessionId: session.id }))}
        onRemove={() => client.removeSessionWorktree({ sessionId: session.id })}
      />
      {status !== "live" && (
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
          <p role="status">
            {reloading
              ? "Reloading the transcript…"
              : unavailable
                ? "The transcript is unavailable."
                : status === "retrying"
                  ? "Reconnecting to the transcript…"
                  : "Loading the transcript…"}
          </p>
          {status === "failed" && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={reloading}
              onClick={() => void reload()}
            >
              Retry transcript
            </Button>
          )}
          {reloadError && (
            <p role="alert" className="text-destructive">
              {reloadError}
            </p>
          )}
        </div>
      )}
      <TranscriptView
        live={status === "live" && isReady}
        items={items}
        flowing={flowing}
        transcript={transcript}
        pending={pending}
        feedback={feedback}
        modes={options.data?.modes}
        disabled={closed || status !== "live"}
        onPermission={(entry, outcome) => void permission(entry, outcome)}
        onQuestion={(entry, outcome) => void question(entry, outcome)}
      />
      {usage && (
        <div
          role="group"
          aria-label="Usage"
          className="flex flex-wrap justify-end gap-x-3 px-4 py-1.5 text-xs text-muted-foreground"
        >
          {(usage.used !== undefined || usage.size !== undefined) && (
            <span>
              Context: {usage.used?.toLocaleString() ?? "—"}
              {usage.size === undefined ? "" : ` / ${usage.size.toLocaleString()}`} tokens
            </span>
          )}
          {usage.cost && (
            <span>
              Cost: {usage.cost.amount.toLocaleString(undefined, { maximumFractionDigits: 6 })}{" "}
              {usage.cost.currency}
            </span>
          )}
        </div>
      )}
      <Composer
        disabledReason={
          closed
            ? "This session is closed."
            : unavailable
              ? "The transcript is unavailable."
              : undefined
        }
        cancelLabel={
          closed
            ? undefined
            : activity !== "idle"
              ? waiting
                ? "Cancel turn and queue"
                : "Cancel turn"
              : waiting
                ? "Drop waiting prompts"
                : undefined
        }
        onPrompt={chat.prompt}
        onCancel={() => client.cancelSession({ sessionId: session.id })}
      />
    </div>
  )
}

/** A session named by a just-accepted create call may reach the list later. */
export const missingAfterMs = 5_000

export function SessionPage() {
  const { sessionId } = useParams({ from: "/sessions/$sessionId" })
  const { sessions, ready } = useSessionSummaries()
  const { projects } = useProjects()
  const session = sessions.find((candidate) => candidate.id === sessionId)
  const project = projects.find((candidate) => candidate.id === session?.projectId)
  const [waitedFor, setWaitedFor] = useState<string | undefined>(undefined)
  useEffect(() => {
    const timer = setTimeout(() => setWaitedFor(sessionId), missingAfterMs)
    return () => clearTimeout(timer)
  }, [sessionId])
  const certain = ready && waitedFor === sessionId
  const shown = session === undefined ? (certain ? "missing" : "loading") : "session"
  useEffect(() => {
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    document.querySelector<HTMLElement>(`[data-session-page="${shown}"] h1`)?.focus()
  }, [shown])
  return (
    <SessionView ready={certain}>
      {session && <SessionChat key={session.id} session={session} project={project} />}
    </SessionView>
  )
}
