import {
  type AttachmentRow,
  type Connection,
  type EntryRow,
  type FeedStatus,
  type Store,
  type WorkstreamAction,
  type WorkstreamRow,
  withPendingMembership,
  withPendingWorkstream,
  workstreamHistory
} from "@kunkodo/client"
import type { CreatedSession, SessionId, WorkstreamId } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useApp, useStore } from "../AppContext.tsx"

const fixed = <T>(value: T): Store<T> => ({ getSnapshot: () => value, subscribe: () => () => {} })
const noPending = fixed<readonly WorkstreamAction[]>([])
const noFeed = fixed<{ readonly status: FeedStatus }>({ status: "stopped" })
const noConnection = fixed<Connection>({ status: "live" })
const none: ReadonlyArray<never> = []

/** The page's client of the Workstream Coordinator, where the host gives one. */
export const useCoordinator = () => useApp().client.coordinator

/** The sentence every workstream feature shows while the Coordinator cannot be reached. */
export const coordinatorDown =
  "The Workstream Coordinator is unavailable. Workstreams cannot be read or changed until it is back; sessions still work."

/**
 * Why workstreams cannot be changed now, or `undefined` while the page is
 * connected to the Coordinator and its feeds are live.
 */
export const useCoordinatorProblem = (): string | undefined => {
  const coordinator = useCoordinator()
  const connection = useStore(coordinator?.connection ?? noConnection)
  return coordinator !== undefined && connection.status !== "live" ? coordinatorDown : undefined
}

/** The workstream client's pending actions: what the engineer asked for and is not confirmed. */
export const usePendingWorkstreamActions = (): readonly WorkstreamAction[] =>
  useStore(useCoordinator()?.pending ?? noPending)

/**
 * Every workstream, with any edit the engineer has pending shown over it.
 * `ready` once the feed has caught up: until then the list may be short.
 */
export const useWorkstreams = (): {
  readonly workstreams: ReadonlyArray<WorkstreamRow>
  readonly ready: boolean
} => {
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator?.workstreams)
  const { status } = useStore(coordinator?.workstreamState ?? noFeed)
  const pending = usePendingWorkstreamActions()
  const workstreams = useMemo(
    () =>
      ((data as ReadonlyArray<WorkstreamRow> | undefined) ?? none).map((row) =>
        withPendingWorkstream(row, pending)
      ),
    [data, pending]
  )
  return { workstreams, ready: status === "live" }
}

/** A workstream's entries in log order, and each decision's derived state. */
export const useWorkstreamHistory = (workstreamId: WorkstreamId) => {
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator?.entries)
  const { status } = useStore(coordinator?.entryState ?? noFeed)
  const history = useMemo(
    () => workstreamHistory(workstreamId, (data as ReadonlyArray<EntryRow> | undefined) ?? none),
    [workstreamId, data]
  )
  return { ...history, ready: status === "live" }
}

/**
 * The sessions in a workstream, from the Coordinator's attachments, with the
 * engineer's pending moves shown: a session being moved in is listed, one
 * being moved out or detached is not.
 */
export const useWorkstreamSessions = (workstreamId: WorkstreamId) => {
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator?.attachments)
  const { status } = useStore(coordinator?.attachmentState ?? noFeed)
  const pending = usePendingWorkstreamActions()
  const sessions = useMemo(() => {
    const rows = (data as ReadonlyArray<AttachmentRow> | undefined) ?? none
    const ids = new Set<SessionId>(rows.map((row) => row.sessionId))
    for (const { type, input } of pending) if (type === "attach") ids.add(input.sessionId)
    const byId = new Map(rows.map((row) => [row.sessionId, row]))
    return [...ids]
      .filter((id) => withPendingMembership(id, byId.get(id)?.attachment, pending) === workstreamId)
      .map((id) => ({
        sessionId: id,
        attachedAt: byId.get(id)?.attachment?.attachedAt,
        pending: pending.some(({ type, input }) => type === "attach" && input.sessionId === id)
      }))
      .toSorted((left, right) => (left.attachedAt ?? Infinity) - (right.attachedAt ?? Infinity))
  }, [data, pending, workstreamId])
  return { sessions, ready: status === "live" }
}

/**
 * The workstream a session is in, as the Coordinator's feed has it: `null`
 * in none, `undefined` while that is not known. For a session this page
 * created, the creation's answer is read against the feed, so that a write the
 * feed has yet to show is never taken for "not in one" (decision 0022).
 * `shown` puts the engineer's pending attach, move or detach over it.
 */
export const useSessionMembership = (
  sessionId: SessionId,
  start: Pick<CreatedSession, "id" | "workstream"> | undefined
) => {
  const coordinator = useCoordinator()
  // Read for the renders: the client's lookups read the collection itself.
  useLiveQuery(() => coordinator?.attachments)
  useStore(coordinator?.attachmentState ?? noFeed)
  const pending = usePendingWorkstreamActions()
  const committed =
    coordinator === undefined
      ? undefined
      : start === undefined
        ? coordinator.membership(sessionId)
        : coordinator.membershipAfterCreate(start)
  return {
    committed,
    shown: withPendingMembership(sessionId, committed, pending),
    pending: pending.some(
      ({ type, input }) => (type === "attach" || type === "detach") && input.sessionId === sessionId
    )
  }
}
