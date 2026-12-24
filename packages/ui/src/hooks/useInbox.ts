import {
  decisionInbox,
  inboxItemKey,
  inboxSessionIds,
  pendingDecisionReviews,
  sessionInbox,
  type AttachmentRow,
  type EntryRow,
  type MachineRow
} from "@kunkodo/client"
import type { SessionId } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useApp, useStore } from "../AppContext.tsx"
import { useAgentManagerStatus } from "./useConnection.ts"
import { useSessionSummaries } from "./useLists.ts"
import { useCoordinator, useEntryFeedStatus } from "./useWorkstreams.ts"

const none: readonly never[] = []

/** The committed inbox with pending review actions alongside it. */
export function useInbox() {
  const coordinator = useCoordinator()
  const { client } = useApp()
  const coordinatorConnection = useStore(coordinator.connection).status
  const agentConnection = useStore(client.connection).status
  const agentManager = useAgentManagerStatus()?.state
  const { data, isReady: entriesReady } = useLiveQuery(() => coordinator.entries)
  const { data: attachments, isReady: attachmentsReady } = useLiveQuery(
    () => coordinator.attachments
  )
  const { data: machines, isReady: machinesReady } = useLiveQuery(() => coordinator.machines)
  const identity = useStore(coordinator.identity)
  const { localMemberId } = useStore(coordinator.ownershipState)
  const machineId = coordinator.target.machineId
  const entryStatus = useEntryFeedStatus()
  const attachmentStatus = useStore(coordinator.attachmentState).status
  const machineStatus = useStore(coordinator.machineState).status
  const listStatus = useStore(client.listState).status
  const { sessions, ready: sessionsReady } = useSessionSummaries()
  const needsIdentity = machineId !== undefined || (machines?.length ?? 0) > 0
  let unavailable: string | undefined
  if (coordinatorConnection === "revoked")
    unavailable = "This machine was revoked by the Workstream Coordinator."
  else if (coordinatorConnection === "retrying" || coordinatorConnection === "unproven")
    unavailable = "The Workstream Coordinator is unavailable."
  else if (agentManager === "stopped") unavailable = "The Agent Manager is stopped."
  else if (
    agentManager === "failed" ||
    agentConnection === "retrying" ||
    agentConnection === "unproven"
  )
    unavailable = "The Agent Manager is unavailable."

  const ready =
    unavailable === undefined &&
    sessionsReady &&
    listStatus === "live" &&
    entriesReady &&
    entryStatus === "live" &&
    attachmentsReady &&
    attachmentStatus === "live" &&
    machinesReady &&
    machineStatus === "live" &&
    (!needsIdentity || identity !== undefined)
  const stale =
    unavailable === undefined
      ? ready
        ? undefined
        : "The inbox is catching up and may be out of date."
      : `${unavailable} The inbox may be out of date.`
  const writes = useStore(coordinator.decisionWrites)
  const local = useMemo(
    () =>
      inboxSessionIds(
        sessions,
        (attachments as readonly AttachmentRow[] | undefined) ?? none,
        machineId,
        identity === undefined
          ? undefined
          : {
              memberId: identity.memberId,
              localMemberId,
              machines: (machines as readonly MachineRow[] | undefined) ?? none
            }
      ),
    [attachments, identity, localMemberId, machineId, machines, sessions]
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
  const requests = useMemo(() => sessionInbox(sessions), [sessions])
  const pendingReviews = useMemo(() => pendingDecisionReviews(writes), [writes])
  return {
    decisions: localDecisions,
    requests,
    pendingReviews,
    count: localDecisions.length + requests.length,
    decisionCount: localDecisions.length,
    entryStatus,
    ready,
    stale,
    /** Whether the session is on a machine of the engineer's: the inbox has no other's. */
    owns: (sessionId: SessionId) => local.has(sessionId)
  }
}
