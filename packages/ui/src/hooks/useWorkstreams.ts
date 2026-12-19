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
import type { SessionId, SessionWorkstreamStart, WorkstreamId } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useMemo } from "react"
import { useApp, useStore } from "../AppContext.tsx"
import {
  membershipsWithPending,
  type ProjectMap,
  projectsOfWorkstreams,
  projectsWaitingForAgentManager,
  projectsWaitingForCoordinator
} from "../lib/workstreamProjects.ts"
import { useProjects, useSessionSummaries } from "./useLists.ts"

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

/** Why an action waits while the Coordinator's feeds catch up: they confirm every write. */
export const coordinatorCatchingUp = "Waiting for the Workstream Coordinator's record to catch up."

/**
 * Why the Coordinator cannot be reached, or `undefined` while the page is
 * connected to it: what the pages say about it.
 */
export const useCoordinatorProblem = (): string | undefined => {
  const coordinator = useCoordinator()
  const connection = useStore(coordinator?.connection ?? noConnection)
  return coordinator !== undefined && connection.status !== "live" ? coordinatorDown : undefined
}

/**
 * Why no workstream action can be taken now: the Coordinator unreachable, or
 * one of its feeds not live, which the client needs to confirm a write. Drafts
 * and retry keys stay meanwhile.
 */
export const useWorkstreamsBlocked = (): string | undefined => {
  const coordinator = useCoordinator()
  const problem = useCoordinatorProblem()
  const feeds = [
    useStore(coordinator?.workstreamState ?? noFeed).status,
    useStore(coordinator?.entryState ?? noFeed).status,
    useStore(coordinator?.attachmentState ?? noFeed).status
  ]
  if (coordinator === undefined) return undefined
  return problem ?? (feeds.every((status) => status === "live") ? undefined : coordinatorCatchingUp)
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
 * How a session's start in a workstream went, as far as this page knows: the
 * Agent Manager's outcome (`SessionWorkstreamStart`), `"none"` when the
 * session asked for none (or an older Agent Manager does not say), or
 * `undefined` while not even that is known.
 */
export type KnownStart = SessionWorkstreamStart | "none" | undefined

/**
 * The workstream a session is in, as the Coordinator's feed has it: `null`
 * in none, `undefined` while that is not known. The start's outcome is read
 * against the feed (decisions 0016, 0022). A live feed with no row can leave
 * the start unconfirmed while still allowing an explicit attachment.
 * `shown` puts the engineer's pending attach, move or detach over that state.
 */
export const useSessionMembership = (sessionId: SessionId, start: KnownStart) => {
  const coordinator = useCoordinator()
  // Read for the renders: the client's lookups read the collection itself.
  useLiveQuery(() => coordinator?.attachments)
  useStore(coordinator?.attachmentState ?? noFeed)
  const pending = usePendingWorkstreamActions()
  const committed =
    coordinator === undefined || start === undefined
      ? undefined
      : coordinator.membershipAfterCreate({
          id: sessionId,
          ...(start === "none" ? {} : { workstream: start })
        })
  return {
    committed,
    shown: withPendingMembership(
      sessionId,
      committed === "start-unconfirmed" ? undefined : committed,
      pending
    ),
    /** The attachment row's place in the log, to settle a change the feed showed late. */
    cursor: coordinator?.attachments.get(sessionId)?.cursor ?? 0
  }
}

/**
 * The projects each workstream touches and the workstreams that touch each
 * project, derived from the Coordinator's attachments (with the engineer's
 * pending moves) and the Agent Manager's sessions and projects. `waiting`
 * says why it may be incomplete while either feed is not live: until then
 * an empty or short set means nothing.
 */
export const useWorkstreamProjects = (): ProjectMap & { readonly waiting: string | undefined } => {
  const { client } = useApp()
  const coordinator = useCoordinator()
  const { data } = useLiveQuery(() => coordinator?.attachments)
  const attachments = useStore(coordinator?.attachmentState ?? noFeed).status
  const list = useStore(client.listState).status
  const pending = usePendingWorkstreamActions()
  const { sessions } = useSessionSummaries()
  const { projects } = useProjects()
  const map = useMemo(
    () =>
      projectsOfWorkstreams(
        membershipsWithPending((data as ReadonlyArray<AttachmentRow> | undefined) ?? none, pending),
        sessions,
        projects
      ),
    [data, pending, sessions, projects]
  )
  const waiting =
    attachments !== "live"
      ? projectsWaitingForCoordinator
      : list !== "live"
        ? projectsWaitingForAgentManager
        : undefined
  return { ...map, waiting }
}
