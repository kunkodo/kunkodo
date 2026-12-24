import type { SessionId, SessionSummary } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { Monitor } from "lucide-react"
import { agentName } from "../../lib/agents.ts"
import { activityOf, sessionTitle } from "../../lib/sessions.ts"
import { ownerLine, type SessionOwner } from "../../lib/team.ts"
import { ActivityIcon } from "../shell/ActivityIcon.tsx"

export interface WorkstreamSessionLine {
  readonly sessionId: SessionId
  /** Being moved here: the engineer's choice, not confirmed yet. */
  readonly pending: boolean
  /** The member and machine it is on, where that is not this one. */
  readonly owner?: SessionOwner | undefined
}

/**
 * The sessions in a workstream: the Coordinator's attachments, named from the
 * Agent Manager's session list. One that is not on this machine is named by
 * the end of its id, with the member and machine it is on, and opens to be
 * read (team-coordinator 0008).
 */
export function WorkstreamSessions({
  lines,
  sessions,
  ready,
  listed = true
}: {
  readonly lines: ReadonlyArray<WorkstreamSessionLine>
  readonly sessions: ReadonlyArray<SessionSummary>
  /** Whether the attachments have been read; until then an empty list means nothing. */
  readonly ready: boolean
  /** Whether the session list has been read; until then none is known not to be here. */
  readonly listed?: boolean | undefined
}) {
  if (lines.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        {ready ? "No sessions in this workstream." : "Loading its sessions…"}
      </p>
    )
  return (
    <ul aria-label="Sessions" className="flex flex-col gap-px">
      {lines.map(({ sessionId, pending, owner }) => {
        const session = sessions.find((candidate) => candidate.id === sessionId)
        return (
          <li key={sessionId} className="flex h-7 items-center gap-2 text-sm">
            {session === undefined ? (
              <Link
                to="/sessions/$sessionId"
                params={{ sessionId }}
                title={sessionId}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Monitor aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate">Session {sessionId.slice(-8)}</span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {owner !== undefined
                    ? ownerLine(owner)
                    : listed
                      ? "Not on this machine"
                      : "Loading…"}
                </span>
              </Link>
            ) : (
              <Link
                to="/sessions/$sessionId"
                params={{ sessionId }}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ActivityIcon activity={activityOf(session)} />
                <span className="min-w-0 truncate">{sessionTitle(session)}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {agentName(session.agent)}
                  {session.checker === undefined ? "" : " · Checker"}
                </span>
              </Link>
            )}
            {pending ? <span className="text-xs text-muted-foreground">Moving here…</span> : null}
          </li>
        )
      })}
    </ul>
  )
}
