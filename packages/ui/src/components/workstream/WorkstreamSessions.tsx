import type { SessionId, SessionSummary } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { agentName } from "../../lib/agents.ts"
import { activityOf, sessionTitle } from "../../lib/sessions.ts"
import { ActivityIcon } from "../shell/ActivityIcon.tsx"

export interface WorkstreamSessionLine {
  readonly sessionId: SessionId
  /** Being moved here: the engineer's choice, not confirmed yet. */
  readonly pending: boolean
}

/**
 * The sessions in a workstream: the Coordinator's attachments, named from the
 * Agent Manager's session list. A session the Agent Manager does not have,
 * such as one from another machine, is named by its id.
 */
export function WorkstreamSessions({
  lines,
  sessions,
  ready
}: {
  readonly lines: ReadonlyArray<WorkstreamSessionLine>
  readonly sessions: ReadonlyArray<SessionSummary>
  /** Whether the attachments have been read; until then an empty list means nothing. */
  readonly ready: boolean
}) {
  if (lines.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        {ready ? "No sessions in this workstream." : "Loading its sessions…"}
      </p>
    )
  return (
    <ul aria-label="Sessions" className="flex flex-col gap-px">
      {lines.map(({ sessionId, pending }) => {
        const session = sessions.find((candidate) => candidate.id === sessionId)
        return (
          <li key={sessionId} className="flex h-7 items-center gap-2 text-sm">
            {session === undefined ? (
              <span className="min-w-0 flex-1 truncate text-muted-foreground" title={sessionId}>
                A session not on this machine ({sessionId.slice(-12)})
              </span>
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
