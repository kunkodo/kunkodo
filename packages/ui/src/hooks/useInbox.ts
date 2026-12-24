import {
  decisionInbox,
  inboxItemKey,
  inboxSessionIds,
  pendingDecisionReviews,
  sessionInbox,
  type AttachmentRow,
  type EntryRow
} from "@kunkodo/client"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useStore } from "../AppContext.tsx"
import { useSessionSummaries } from "./useLists.ts"
import { useCoordinator, useEntryFeedStatus } from "./useWorkstreams.ts"

const none: readonly never[] = []

/** The committed inbox with pending review actions alongside it. */
export function useInbox() {
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator.entries)
  const { data: attachments } = useLiveQuery(() => coordinator.attachments)
  const machineId = coordinator.target.machineId
  const entryStatus = useEntryFeedStatus()
  const { sessions, ready } = useSessionSummaries()
  const writes = useStore(coordinator.decisionWrites)
  const local = useMemo(
    () =>
      inboxSessionIds(
        sessions,
        (attachments as readonly AttachmentRow[] | undefined) ?? none,
        machineId
      ),
    [attachments, machineId, sessions]
  )
  // Each item with its key across regrouping (`inboxItemKey`), which the page
  // keeps the engineer's choices by and the alerts announce once by.
  const decisions = useMemo(() => {
    const rows = (data as readonly EntryRow[] | undefined) ?? none
    return decisionInbox(rows)
  }, [data])
  const localDecisions = useMemo(
    () =>
      decisions
        .filter(({ sessionId }) => local.has(sessionId))
        .map((item) => ({
          ...item,
          key: inboxItemKey(item)
        })),
    [decisions, local]
  )
  const requests = useMemo(
    () => sessionInbox(sessions.filter(({ id }) => local.has(id))),
    [local, sessions]
  )
  const pendingReviews = useMemo(() => pendingDecisionReviews(writes), [writes])
  return {
    decisions: localDecisions,
    requests,
    pendingReviews,
    count: localDecisions.length + requests.length,
    decisionCount: localDecisions.length,
    entryStatus,
    ready: ready && entryStatus === "live"
  }
}
