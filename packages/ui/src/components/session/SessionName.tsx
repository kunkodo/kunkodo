import type { SessionId } from "@kunkodo/protocol"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { useApp } from "../../AppContext.tsx"
import { useSessionSummaries } from "../../hooks/useLists.ts"
import { useSessionPlaces } from "../../hooks/useTeam.ts"
import { isTagged } from "../../lib/errors.ts"
import { sessionTitle } from "../../lib/sessions.ts"
import { ownedSession } from "../../lib/team.ts"

const linkClass = "underline underline-offset-2 hover:text-foreground"

/**
 * A session by its title once the list has it, as a link to it. One the list,
 * once read, lacks, as when an entry arrives before its session's row, is
 * asked of the Agent Manager, and is "not on this machine" only once it says
 * it has no such session (client 0019); until then it is "a session". One on
 * another machine goes by its member and machine, and links to the
 * Coordinator's copy of its transcript (team-coordinator 0008).
 */
export function SessionName({ sessionId }: { readonly sessionId: string }) {
  const { client } = useApp()
  const list = useSessionSummaries()
  const listed = list.sessions.find((session) => session.id === sessionId)
  const asked = useQuery({
    queryKey: ["session", sessionId],
    queryFn: ({ signal }) => client.getSession({ sessionId: sessionId as SessionId }, signal),
    // Only once the list is read: until then, missing from it means nothing.
    enabled: list.ready && listed === undefined,
    retry: false
  })
  const known = listed ?? asked.data
  const missing = isTagged(asked.error) && asked.error._tag === "SessionNotFound"
  const { attached, owner } = useSessionPlaces().place(sessionId as SessionId)
  const elsewhere = owner === undefined ? "a session not on this machine" : ownedSession(owner)
  return known ? (
    <Link to="/sessions/$sessionId" params={{ sessionId }} className={linkClass}>
      {sessionTitle(known)}
    </Link>
  ) : missing && attached ? (
    <Link to="/sessions/$sessionId" params={{ sessionId }} className={linkClass} title={sessionId}>
      {elsewhere}
    </Link>
  ) : (
    <span title={sessionId}>{missing ? elsewhere : "a session"}</span>
  )
}
