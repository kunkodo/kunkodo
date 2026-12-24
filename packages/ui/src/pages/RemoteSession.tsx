import type { TranscriptEntry, TranscriptStatus } from "@kunkodo/client"
import type { SessionId } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { Link, useLocation } from "@tanstack/react-router"
import { Eye, Layers } from "lucide-react"
import { useMemo, useState } from "react"
import { useApp, useStore } from "../AppContext.tsx"
import { SessionLayout } from "../components/session/SessionLayout.tsx"
import { TranscriptView } from "../components/session/TranscriptView.tsx"
import { UsageLine } from "../components/session/UsageLine.tsx"
import { Button } from "../components/ui/button.tsx"
import { transcriptCursorOf } from "../components/workstream/Evidence.tsx"
import { useForgeItems } from "../hooks/useForge.ts"
import { usePageTitle } from "../hooks/usePageTitle.ts"
import { useDecisionNames, useSessionPointers } from "../hooks/useSessionRecords.ts"
import { useSessionPlaces } from "../hooks/useTeam.ts"
import { useCoordinatorProblem, useWorkstreams } from "../hooks/useWorkstreams.ts"
import { describeError } from "../lib/errors.ts"
import { capital, ownedSession, ownerLine, type SessionOwner } from "../lib/team.ts"
import { transcriptItems } from "../lib/transcript.ts"

const empty: readonly TranscriptEntry[] = []
const noPending: readonly never[] = []
const noFeedback = {}
const noAnswer = () => {}

/** Where the session was when its machine last copied to the Coordinator. */
const lastState = ({ state, closedAt }: TranscriptStatus): string | undefined =>
  closedAt !== undefined
    ? "Closed"
    : state === undefined
      ? undefined
      : state === "running"
        ? "Working"
        : state === "requires_action"
          ? "Waiting for an answer"
          : state === "idle"
            ? "Idle"
            : undefined

/** The header of a session on another machine: whose it is and where, and nothing to change. */
function RemoteHeader({
  sessionId,
  title,
  owner,
  transcript,
  copied
}: {
  readonly sessionId: SessionId
  readonly title: string
  readonly owner: SessionOwner | undefined
  readonly transcript: TranscriptStatus
  /** Whether the Coordinator has a copy of its transcript. */
  readonly copied: boolean
}) {
  const { coordinator } = useApp().client
  const { workstreams } = useWorkstreams()
  const state = lastState(transcript)
  const workstreamId = coordinator.attachments.get(sessionId)?.attachment?.workstreamId
  const workstream = workstreams.find(({ id }) => id === workstreamId)
  return (
    <header className="flex shrink-0 flex-col gap-1 border-b px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h1
          tabIndex={-1}
          title={title}
          className="line-clamp-2 min-w-0 font-medium wrap-anywhere outline-none"
        >
          {title}
        </h1>
        <span className="inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-xs font-medium text-muted-foreground">
          <Eye aria-hidden className="size-3" />
          Read only
        </span>
        <span className="text-xs text-muted-foreground">
          {owner === undefined ? "Not on this machine" : ownerLine(owner)}
          {state === undefined ? "" : ` · ${state} when last copied`}
        </span>
      </div>
      {copied ? (
        <p className="text-xs text-muted-foreground">
          The Workstream Coordinator's copy of the transcript, which can be behind the session.
        </p>
      ) : null}
      {workstreamId === undefined ? null : (
        <p className="flex flex-wrap items-center gap-x-2 text-xs">
          <Layers aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-muted-foreground">Workstream:</span>
          <Link
            to="/workstreams/$workstreamId"
            params={{ workstreamId }}
            className="min-w-0 font-medium wrap-anywhere underline-offset-2 hover:underline"
          >
            {workstream?.title ?? "A workstream not loaded yet"}
          </Link>
        </p>
      )}
    </header>
  )
}

/**
 * A session on another machine, a teammate's or one's own, from the
 * transcript its machine copied to the Coordinator (team-coordinator 0005,
 * 0008). It can only be read: no prompt box, no answers, and nothing to
 * rename, close, attach, move or follow.
 */
export function RemoteSession({ sessionId }: { readonly sessionId: SessionId }) {
  const { client } = useApp()
  const chat = client.session(sessionId)
  const { data, isReady } = useLiveQuery(chat.entries)
  const { position, status } = useStore(chat.progress)
  const transcript = position.status
  const { place } = useSessionPlaces()
  const { owner } = place(sessionId)
  const title =
    transcript.title ??
    (owner === undefined ? "A session not on this machine" : capital(ownedSession(owner)))
  usePageTitle(title)
  const items = useMemo(
    () => transcriptItems(data ?? empty, position.inFlight, noPending),
    [data, position.inFlight]
  )
  const flowing = useMemo(
    () => new Set(position.inFlight.map((entry) => entry.id)),
    [position.inFlight]
  )
  const pointers = useSessionPointers(sessionId)
  const decisionName = useDecisionNames()
  const forgeItem = useForgeItems()
  const startAt = transcriptCursorOf(useLocation({ select: (location) => location.hash }))
  const problem = useCoordinatorProblem()
  const [reloading, setReloading] = useState(false)
  const [reloadError, setReloadError] = useState<string>()
  const missing = status === "missing"
  const stopped = missing || status === "failed"
  async function reload() {
    if (reloading) return
    setReloading(true)
    setReloadError(undefined)
    try {
      await chat.entries.reload()
    } catch (error) {
      // That there is still none is what the page says already.
      if (chat.progress.getSnapshot().status !== "missing") setReloadError(describeError(error))
    } finally {
      setReloading(false)
    }
  }
  return (
    <SessionLayout
      header={
        <RemoteHeader
          sessionId={sessionId}
          title={title}
          owner={owner}
          transcript={transcript}
          copied={!missing}
        />
      }
      status={
        status !== "live" && (
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-1.5 text-xs text-muted-foreground">
            <p role="status">
              {reloading
                ? "Reading the transcript…"
                : missing
                  ? "The Workstream Coordinator has no transcript of this session. Its machine copies it while the session is in a workstream."
                  : status === "failed"
                    ? "The transcript is unavailable."
                    : (problem ??
                      (status === "retrying"
                        ? "Reconnecting to the transcript…"
                        : "Loading the transcript…"))}
            </p>
            {stopped && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={reloading || problem !== undefined}
                focusableWhenDisabled
                title={problem}
                onClick={() => void reload()}
              >
                Look again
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
        missing ? null : (
          <TranscriptView
            key={startAt ?? "end"}
            live={status === "live" && isReady}
            items={items}
            pointers={pointers}
            sessionId={sessionId}
            startAt={startAt}
            flowing={flowing}
            transcript={transcript}
            pending={noPending}
            feedback={noFeedback}
            decisionName={decisionName}
            forgeItem={forgeItem}
            disabled
            speaker={
              owner === undefined || owner.isYou ? "You" : (owner.member ?? "Someone on the team")
            }
            copiedFrom={owner?.machine ?? "the machine it ran on"}
            onPermission={noAnswer}
            onQuestion={noAnswer}
          />
        )
      }
      footer={<UsageLine usage={transcript.usage} />}
    />
  )
}
