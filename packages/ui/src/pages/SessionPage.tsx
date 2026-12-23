import {
  type EntryRow,
  type PendingAction,
  sessionPointers,
  type TranscriptEntry
} from "@kunkodo/client"
import type {
  CreatedSession,
  EntryId,
  PermissionOutcome,
  Project,
  QuestionOutcome,
  Session,
  SessionId,
  SessionSummary
} from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useQuery } from "@tanstack/react-query"
import { Link, useLocation, useParams } from "@tanstack/react-router"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { type AppClient, useApp, useStore } from "../AppContext.tsx"
import { useAppMemory, useKeyed } from "../AppMemory.tsx"
import { connectionNoticeId } from "../components/connection/ConnectionNotice.tsx"
import { Composer } from "../components/session/Composer.tsx"
import { SessionHeader } from "../components/session/SessionHeader.tsx"
import { TranscriptView } from "../components/session/TranscriptView.tsx"
import { transcriptCursorOf } from "../components/workstream/Evidence.tsx"
import { Button } from "../components/ui/button.tsx"
import { SessionFollowing } from "../components/workstream/SessionFollowing.tsx"
import { RunLink } from "../components/workflow/WorkflowActions.tsx"
import { type Membership, SessionWorkstream } from "../components/workstream/SessionWorkstream.tsx"
import { agentOptionsQuery } from "../hooks/queries.ts"
import { useNotConnected } from "../hooks/useConnection.ts"
import { useForgeItems } from "../hooks/useForge.ts"
import { useProjects, useSessionSummaries } from "../hooks/useLists.ts"
import { usePageTitle } from "../hooks/usePageTitle.ts"
import {
  type KnownStart,
  useCoordinatorProblem,
  useSessionMembership,
  useWorkstreams,
  useWorkstreamsBlocked
} from "../hooks/useWorkstreams.ts"
import { describeError, isTagged } from "../lib/errors.ts"
import { entryName } from "../lib/links.ts"
import { forgetResolvedQuestions } from "../lib/memory.ts"
import { activityOf, sessionTitle } from "../lib/sessions.ts"
import { transcriptItems, type AnswerFeedback } from "../lib/transcript.ts"
import { groupWorkstreams, startFailure } from "../lib/workstreams.ts"
import { Page } from "./Page.tsx"

const empty: readonly TranscriptEntry[] = []

export type SessionShown = "session" | "loading" | "missing"

/**
 * The session page around its chat: the chat once the session is known, else
 * why not. "Missing" only once the Agent Manager said it has no such session.
 */
export function SessionView({
  children,
  shown,
  note,
  onRetry,
  retrying = false,
  unavailable
}: {
  readonly children?: ReactNode
  readonly shown: SessionShown
  /** Why it is still loading, when that is more than waiting. */
  readonly note?: string | undefined
  /** Asks the Agent Manager for the session again, after that failed. */
  readonly onRetry?: (() => void) | undefined
  readonly retrying?: boolean | undefined
  /** Why it cannot be asked now, such as no connection. */
  readonly unavailable?: string | undefined
}) {
  return (
    <div data-session-page={shown} className="contents">
      {shown === "session" ? (
        children
      ) : shown === "missing" ? (
        <Page title="No such session" description="The Agent Manager has no session by this id." />
      ) : (
        // Failed, until asked again: then loading once more, on the same
        // heading element, so that focus stays on Retry.
        <Page
          title={
            note !== undefined && onRetry !== undefined && !retrying
              ? "Could not load the session"
              : "Loading the session…"
          }
          description={note}
        >
          {note === undefined || onRetry === undefined ? null : (
            // The same button throughout, retrying or not, so the keyboard stays on it.
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={retrying || unavailable !== undefined}
                focusableWhenDisabled
                aria-describedby={unavailable === undefined ? undefined : connectionNoticeId}
                onClick={onRetry}
              >
                {retrying ? "Retrying…" : "Retry"}
              </Button>
            </div>
          )}
        </Page>
      )}
    </div>
  )
}

/**
 * The parts of a session's page, one above the other: the header, bounded,
 * then the transcript, which keeps at least a few lines in a small window,
 * then the rest. The page scrolls when even that does not fit.
 */
export function SessionLayout({
  header,
  status,
  transcript,
  footer
}: {
  readonly header: ReactNode
  readonly status?: ReactNode
  readonly transcript: ReactNode
  readonly footer: ReactNode
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      {status}
      {/* 200px: 160 for reading, and the transcript's row of controls (37px). */}
      <div data-slot="session-transcript" className="flex min-h-50 flex-1 flex-col">
        {transcript}
      </div>
      {footer}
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
  const [feedback, setFeedback] = useState<Record<string, AnswerFeedback>>({})
  const [reloadError, setReloadError] = useState<string>()
  const [reloading, setReloading] = useState(false)
  const unavailable = useNotConnected()
  // With the page: the header, the transcript and errors name modes and
  // models by the agent's names, never by their ids.
  const options = useQuery(agentOptionsQuery(client, session.agent))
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
  const decisionName = useDecisionNames()
  const forgeItem = useForgeItems()
  const pointers = useSessionPointers(session.id)
  // "Open in session at turn N" opens the transcript at the turn's first row.
  const startAt = transcriptCursorOf(useLocation({ select: (location) => location.hash }))
  const transcriptUnavailable = status === "failed" || status === "missing" || status === "stopped"
  const closed = header.closedAt !== undefined
  const activity = activityOf(header)
  const { usage } = transcript
  const waitingIds = closed ? [] : (transcript.waitingPrompts ?? [])
  // A cancel drops only the engineer's own prompts: events and the prompts of
  // a workflow's steps stay waiting.
  const waitingEvents = useMemo(
    () =>
      new Set(
        [...(data ?? empty), ...position.inFlight].flatMap((entry) =>
          entry.type === "event" || (entry.type === "user_message" && entry.workflow !== undefined)
            ? [entry.messageId]
            : []
        )
      ),
    [data, position.inFlight]
  )
  // Closing drops every waiting prompt, events included, counted apart.
  const eventsWaiting = waitingIds.filter((id) => waitingEvents.has(id)).length
  const waitingPrompts = waitingIds.length - eventsWaiting
  const waiting = waitingPrompts > 0
  // A question's answers begun are forgotten once the transcript shows it resolved.
  const memory = useAppMemory()
  useEffect(() => {
    if (memory !== undefined && data !== undefined)
      forgetResolvedQuestions(memory.drafts, session.id, data)
  }, [memory, data, session.id])
  // The prompts the transcript shows, to confirm one sent but unconfirmed.
  const shownPrompts = useMemo(
    () =>
      new Set<string>(
        (data ?? empty).flatMap((entry) => (entry.type === "user_message" ? [entry.messageId] : []))
      ),
    [data]
  )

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
    <SessionLayout
      header={
        <>
          <SessionHeader
            session={header}
            project={project}
            options={options.data}
            optionsError={options.error ?? undefined}
            waitingPrompts={waitingPrompts}
            waitingEvents={eventsWaiting}
            unavailable={unavailable}
            onOptions={() => {
              if (options.isError) void options.refetch()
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
          {header.checker === undefined ? null : <CheckerBar checker={header.checker} />}
          {header.workflow && (
            <p className="border-b px-4 py-1.5 text-xs text-muted-foreground">
              Started by <RunLink runId={header.workflow.runId}>workflow run</RunLink>
              {" · "}Step {header.workflow.stepId}
            </p>
          )}
          <SessionWorkstreamBar sessionId={session.id} coordinator={client.coordinator} />
          {header.checker === undefined ? (
            <SessionFollowingBar sessionId={session.id} canFollow={!closed} />
          ) : null}
        </>
      }
      status={
        status !== "live" && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
            <p role="status">
              {reloading
                ? "Reloading the transcript…"
                : transcriptUnavailable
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
                disabled={reloading || unavailable !== undefined}
                focusableWhenDisabled
                aria-describedby={unavailable === undefined ? undefined : connectionNoticeId}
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
        )
      }
      transcript={
        <TranscriptView
          // Another turn asked for opens the transcript afresh at it.
          key={startAt ?? "end"}
          live={status === "live" && isReady}
          items={items}
          pointers={pointers}
          sessionId={session.id}
          startAt={startAt}
          flowing={flowing}
          transcript={transcript}
          pending={pending}
          feedback={feedback}
          options={options.data}
          agent={session.agent}
          decisionName={decisionName}
          forgeItem={forgeItem}
          disabled={closed}
          blocked={status !== "live" || unavailable !== undefined}
          onPermission={(entry, outcome) => void permission(entry, outcome)}
          onQuestion={(entry, outcome) => void question(entry, outcome)}
        />
      }
      footer={
        <>
          {usage && (
            <div
              role="group"
              aria-label="Usage"
              className="flex shrink-0 flex-wrap justify-end gap-x-3 px-4 py-1.5 text-xs text-muted-foreground"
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
            draftKey={session.id}
            disabledReason={
              closed
                ? "This session is closed."
                : transcriptUnavailable
                  ? "The transcript is unavailable."
                  : undefined
            }
            blockedReason={unavailable}
            shown={shownPrompts}
            cancelLabel={
              closed
                ? undefined
                : activity !== "idle"
                  ? waiting
                    ? "Cancel turn and drop waiting prompts"
                    : "Cancel turn"
                  : waiting
                    ? "Drop waiting prompts"
                    : undefined
            }
            onPrompt={chat.prompt}
            onCancel={() => client.cancelSession({ sessionId: session.id })}
          />
        </>
      }
    />
  )
}

/** The outside actions recorded for the session, from the Coordinator's entries, in log order. */
const useSessionPointers = (sessionId: SessionSummary["id"]) => {
  const { client } = useApp()
  const { data } = useLiveQuery(() => client.coordinator.entries)
  return useMemo(
    () => sessionPointers(sessionId, (data as ReadonlyArray<EntryRow> | undefined) ?? []),
    [data, sessionId]
  )
}

/** A decision's name from the Coordinator's entries, for an event's card. */
const useDecisionNames = () => {
  const { client } = useApp()
  const { data } = useLiveQuery(() => client.coordinator.entries)
  return useMemo(() => {
    const byId = new Map(
      ((data as ReadonlyArray<EntryRow> | undefined) ?? []).map((entry) => [entry.id, entry])
    )
    return (id: EntryId) => {
      const entry = byId.get(id)
      return entry === undefined ? undefined : entryName(entry)
    }
  }, [data])
}

/**
 * What a checker session is (decision-review 0013): read-only, started by
 * Kunkodo to check an agent turn.
 */
function CheckerBar({ checker }: { readonly checker: NonNullable<SessionSummary["checker"]> }) {
  return (
    <p className="shrink-0 border-b px-4 py-1.5 text-xs text-muted-foreground">
      A checker: Kunkodo started it, read-only, to check{" "}
      <Link
        to="/sessions/$sessionId"
        params={{ sessionId: checker.reportingSessionId }}
        className="underline underline-offset-2 hover:text-foreground"
      >
        turn {checker.turn} of the agent session
      </Link>{" "}
      against what its session did. It ends once it has written its check.
    </p>
  )
}

/**
 * The session's workstream, from the Coordinator's attachments, read with how
 * its start in a workstream went: the Agent Manager's outcome on the session's
 * summary, or `CreateSession`'s answer to this page (decisions 0016, 0022).
 * A session the list does not have yet is not known.
 */
function SessionWorkstreamBar({
  sessionId,
  coordinator
}: {
  readonly sessionId: SessionId
  readonly coordinator: AppClient["coordinator"]
}) {
  const memory = useAppMemory()
  const reply = useKeyed(memory?.starts, sessionId)
  const { sessions } = useSessionSummaries()
  const listed = sessions.find((candidate) => candidate.id === sessionId)
  const start = knownStart(listed, reply)
  const { committed, lastRead, shown, cursor } = useSessionMembership(sessionId, start)
  const { workstreams } = useWorkstreams()
  const unavailable = useCoordinatorProblem()
  const blocked = useWorkstreamsBlocked()
  const list = useMemo(
    () => groupWorkstreams(workstreams).flatMap((group) => group.workstreams),
    [workstreams]
  )
  const membership: Membership =
    shown === undefined
      ? committed === "start-unconfirmed"
        ? { state: "start-unconfirmed" }
        : { state: "unknown", lastRead }
      : shown === null
        ? {
            state: "none",
            reason:
              committed === null && start !== undefined && start !== "none"
                ? startFailure(start)
                : undefined
          }
        : { state: "in", workstreamId: shown }
  return (
    <SessionWorkstream
      sessionId={sessionId}
      membership={membership}
      workstreams={list}
      unavailable={unavailable}
      blocked={blocked}
      shows={(answer) => answer.cursor <= cursor}
      onChange={(input) =>
        input.type === "attach"
          ? coordinator.attachSession({
              sessionId,
              workstreamId: input.workstreamId,
              idempotencyKey: input.idempotencyKey
            })
          : coordinator.detachSession({ sessionId, idempotencyKey: input.idempotencyKey })
      }
    />
  )
}

/**
 * What the session follows and its events not delivered, under its
 * workstream (events-integrations 0002, 0003). It follows more only in the
 * workstream the Coordinator's feed has it in. A checker never follows
 * anything, so its page shows none of it.
 */
function SessionFollowingBar({
  sessionId,
  canFollow
}: {
  readonly sessionId: SessionId
  readonly canFollow: boolean
}) {
  const { client } = useApp()
  const { coordinator } = client
  // Read for the renders: the client's lookup reads the collection itself.
  useLiveQuery(() => coordinator.attachments)
  useStore(coordinator.attachmentState)
  const blocked = useWorkstreamsBlocked()
  return (
    <SessionFollowing
      sessionId={sessionId}
      workstreamId={coordinator.membership(sessionId)?.workstreamId}
      canFollow={canFollow}
      blocked={blocked}
    />
  )
}

/**
 * The start's outcome to read membership with: the Agent Manager's, kept with
 * the session, unless it is still unconfirmed and this page has the creation's
 * answer. A session the list does not have yet has no known start.
 */
const knownStart = (
  listed: SessionSummary | undefined,
  reply: Pick<CreatedSession, "workstream"> | undefined
): KnownStart => {
  const kept = listed?.workstreamStart
  const unconfirmed = kept?.type === "failed" && kept.reason === "unconfirmed"
  if (kept !== undefined && !unconfirmed) return kept
  if (reply !== undefined) return reply.workstream ?? "none"
  if (listed === undefined) return undefined
  return kept ?? "none"
}

/** A session as the list has it, from a `Session` read alone: no request known to wait. */
const asSummary = (session: Session): SessionSummary => ({
  ...session,
  pendingPermissions: 0,
  pendingQuestions: 0
})

/**
 * A session's page. The session comes from the list; one this page created
 * shows at once from `CreateSession`'s answer, and one the list does not have
 * (yet) is asked of the Agent Manager directly: only its answer that there is
 * no such session makes the page say so. A list that is slow or reconnecting
 * shows the session as loading, never as missing.
 */
export function SessionPage() {
  const { client } = useApp()
  const memory = useAppMemory()
  const { sessionId } = useParams({ from: "/sessions/$sessionId" })
  const { sessions, ready } = useSessionSummaries()
  const { projects } = useProjects()
  const listed = sessions.find((candidate) => candidate.id === sessionId)
  const created = useKeyed(memory?.created, sessionId)
  const asked = useQuery({
    queryKey: ["session", sessionId],
    queryFn: ({ signal }) => client.getSession({ sessionId: sessionId as SessionId }, signal),
    enabled: ready && listed === undefined && created === undefined,
    retry: false
  })
  const found = created ?? asked.data
  const session = listed ?? (found === undefined ? undefined : asSummary(found))
  const project = projects.find((candidate) => candidate.id === session?.projectId)
  const missing =
    session === undefined && isTagged(asked.error) && asked.error._tag === "SessionNotFound"
  const shown: SessionShown = session !== undefined ? "session" : missing ? "missing" : "loading"
  // The last failure stays while asking again: a new fetch clears the
  // query's own error, and with it the note and its button.
  const [failure, setFailure] = useState<unknown>()
  if (asked.error !== null && asked.error !== failure) setFailure(asked.error)
  if (asked.error === null && asked.data !== undefined && failure !== undefined)
    setFailure(undefined)
  const note =
    failure !== undefined && !missing && session === undefined
      ? `The session list does not have it yet, and the Agent Manager could not be asked: ${describeError(failure)}`
      : undefined
  const unavailable = useNotConnected()
  useEffect(() => {
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    document.querySelector<HTMLElement>(`[data-session-page="${shown}"] h1`)?.focus()
  }, [shown])
  return (
    <SessionView
      shown={shown}
      note={note}
      onRetry={() => void asked.refetch()}
      retrying={asked.isFetching}
      unavailable={unavailable}
    >
      {session && <SessionChat key={session.id} session={session} project={project} />}
    </SessionView>
  )
}
