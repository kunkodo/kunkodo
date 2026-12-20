import { decisionInbox, pendingDecisionReviews, sessionInbox, type EntryRow } from "@kunkodo/client"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useStore } from "../AppContext.tsx"
import { useSessionSummaries } from "./useLists.ts"
import { useCoordinator } from "./useWorkstreams.ts"

const none: readonly never[] = []
const noWrites = { subscribe: () => () => {}, getSnapshot: () => none }

/** The two feeds already held by the app, with action state alongside the committed inbox. */
export function useInbox() {
  const coordinator = useCoordinator()
  const { data, isReady } = useLiveQuery(() => coordinator?.entries)
  const { sessions, ready } = useSessionSummaries()
  const writes = useStore(coordinator?.decisionWrites ?? noWrites)
  const decisions = useMemo(
    () => decisionInbox((data as readonly EntryRow[] | undefined) ?? none),
    [data]
  )
  const requests = useMemo(() => sessionInbox(sessions), [sessions])
  const pendingReviews = useMemo(() => pendingDecisionReviews(writes), [writes])
  return {
    decisions,
    requests,
    pendingReviews,
    count: decisions.length + requests.length,
    decisionCount: decisions.length,
    ready: ready && (coordinator === undefined || isReady)
  }
}
