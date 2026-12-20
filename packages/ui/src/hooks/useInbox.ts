import { decisionInbox, pendingDecisionReviews, sessionInbox, type EntryRow } from "@kunkodo/client"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useStore } from "../AppContext.tsx"
import { inboxItemKey } from "../lib/decisionReview.ts"
import { useSessionSummaries } from "./useLists.ts"
import { useCoordinator, useEntryFeedStatus } from "./useWorkstreams.ts"

const none: readonly never[] = []

/** The two feeds already held by the app, with action state alongside the committed inbox. */
export function useInbox() {
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator.entries)
  const entryStatus = useEntryFeedStatus()
  const { sessions, ready } = useSessionSummaries()
  const writes = useStore(coordinator.decisionWrites)
  // Each item with its key across regrouping (`inboxItemKey`), which the page
  // keeps the engineer's choices by and the alerts announce once by.
  const decisions = useMemo(() => {
    const rows = (data as readonly EntryRow[] | undefined) ?? none
    return decisionInbox(rows).map((item) => ({ ...item, key: inboxItemKey(item, rows) }))
  }, [data])

  const requests = useMemo(() => sessionInbox(sessions), [sessions])
  const pendingReviews = useMemo(() => pendingDecisionReviews(writes), [writes])
  return {
    decisions,
    requests,
    pendingReviews,
    count: decisions.length + requests.length,
    decisionCount: decisions.length,
    entryStatus,
    ready: ready && entryStatus === "live"
  }
}
