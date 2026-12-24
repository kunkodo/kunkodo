import {
  deriveDecisionStates,
  type DecisionState,
  type Entry,
  type EntryBody,
  type EntryId,
  type Machine,
  type MachineId,
  type MemberId,
  type SessionId,
  type SessionSummary
} from "@kunkodo/protocol"
import type { AttachmentRow, EntryRow } from "./WorkstreamCollections.ts"

type Row<T extends EntryBody["type"]> = EntryRow & {
  readonly body: Extract<EntryBody, { readonly type: T }>
}

const hasBody = <T extends EntryBody["type"]>(entry: EntryRow, type: T): entry is Row<T> =>
  entry.body.type === type

export interface InboxDecision {
  readonly entry: Row<"decision">
  readonly state: DecisionState
}

interface DecisionGroup {
  readonly id: string
  readonly sessionId: SessionId
  readonly workstreamId: Entry["workstreamId"]
  readonly decisions: readonly InboxDecision[]
  readonly cursor: number
  readonly turn: number
}

type DecisionInterval = DecisionGroup & { readonly after: string } & (
    | {
        readonly type: "checked"
        readonly reports: readonly Row<"report">[]
        readonly checks: readonly Row<"check">[]
      }
    | { readonly type: "unchecked" }
  )

export type DecisionInboxItem =
  | DecisionInterval
  | (DecisionGroup & { readonly type: "stale"; readonly checks: readonly Row<"check">[] })

type InboxKey = Pick<DecisionGroup, "sessionId" | "workstreamId"> &
  ({ readonly after: string } | { readonly turn: number })

/** An interval keeps its key when checked. Stale reviews have a key for their causing turn. */
export const inboxItemKey = (item: InboxKey) =>
  `${item.workstreamId}:${item.sessionId}:${"after" in item ? `after:${item.after}` : `stale:${item.turn}`}`

export interface SessionInboxItem {
  readonly id: string
  readonly type: "session-input"
  readonly sessionId: SessionId
  readonly session: SessionSummary
}

export function decisionInbox(
  rows: Iterable<EntryRow>,
  ownsSession: (sessionId: SessionId) => boolean = () => true
): readonly DecisionInboxItem[] {
  const orderedRows = Array.from(rows).toSorted((a, b) => a.cursor - b.cursor)
  const states = deriveDecisionStates(orderedRows)
  type Group = {
    readonly workstreamId: Entry["workstreamId"]
    readonly sessionId: SessionId
    readonly entries: Array<EntryRow & { readonly session: NonNullable<Entry["session"]> }>
    readonly checks: Map<number, Row<"check">[]>
  }
  const groups = new Map<string, Group>()
  const checksById = new Map<EntryId, Row<"check">>()
  const groupOf = (workstreamId: Entry["workstreamId"], sessionId: SessionId): Group => {
    const key = `${workstreamId}:${sessionId}`
    const found = groups.get(key)
    if (found) return found
    const group: Group = { workstreamId, sessionId, entries: [], checks: new Map() }
    groups.set(key, group)
    return group
  }

  for (const entry of orderedRows) {
    if (hasBody(entry, "check")) {
      checksById.set(entry.id, entry)
      // A check that only revisited earlier approvals does not close a decision interval.
      if (entry.body.results.length === 0 && (entry.body.stale?.length ?? 0) > 0) continue
      const { id, turn } = entry.body.checkedTurn
      const { checks } = groupOf(entry.workstreamId, id)
      const at = checks.get(turn)
      if (at) at.push(entry)
      else checks.set(turn, [entry])
    } else if (
      entry.session !== undefined &&
      (entry.body.type === "decision" || entry.body.type === "report")
    ) {
      groupOf(entry.workstreamId, entry.session.id).entries.push({
        ...entry,
        session: entry.session
      })
    }
  }

  const items: DecisionInboxItem[] = []
  const staleDecisions = new Set<EntryId>()
  type StaleGroup = Pick<DecisionGroup, "sessionId" | "workstreamId" | "turn"> & {
    cursor: number
    readonly decisions: InboxDecision[]
    readonly checks: Map<EntryId, Row<"check">>
  }
  const staleGroups = new Map<string, StaleGroup>()
  for (const entry of orderedRows) {
    if (!hasBody(entry, "decision")) continue
    const state = states.get(entry.id)
    const staleReason = state?.reviewReasons.find((reason) => reason.type === "stale")
    if (state === undefined || staleReason === undefined) continue
    const check = checksById.get(staleReason.checkId)
    if (check === undefined) continue
    const { id: sessionId, turn } = check.body.checkedTurn
    const { workstreamId } = check
    const id = inboxItemKey({ sessionId, workstreamId, turn })
    const group: StaleGroup = staleGroups.get(id) ?? {
      sessionId,
      workstreamId,
      turn,
      cursor: check.cursor,
      decisions: [],
      checks: new Map()
    }
    group.decisions.push({ entry, state })
    group.cursor = Math.max(group.cursor, check.cursor)
    for (const reason of state.reviewReasons) {
      if (reason.type !== "check" && reason.type !== "stale") continue
      const source = checksById.get(reason.checkId)
      if (source !== undefined) group.checks.set(source.id, source)
    }
    staleGroups.set(id, group)
    staleDecisions.add(entry.id)
  }
  for (const [id, group] of staleGroups) {
    const checks = [...group.checks.values()].toSorted((a, b) => a.cursor - b.cursor)
    items.push({ ...group, id, type: "stale", checks })
  }

  for (const {
    workstreamId,
    sessionId,
    entries: sessionEntries,
    checks: turnChecks
  } of groups.values()) {
    let after = "start"
    const add = (
      interval: ReadonlyArray<EntryRow>,
      turn: number,
      checks: ReadonlyArray<Row<"check">>
    ) => {
      const ordered = interval.toSorted((a, b) => a.cursor - b.cursor)
      const decisions = ordered.flatMap((entry) => {
        const state = states.get(entry.id)
        return hasBody(entry, "decision") && state?.needsReview && !staleDecisions.has(entry.id)
          ? [{ entry, state }]
          : []
      })
      if (decisions.length === 0) return
      const group = {
        sessionId,
        workstreamId,
        decisions,
        turn,
        after,
        cursor: ordered.at(-1)!.cursor
      }
      const key = inboxItemKey(group)
      const check = checks[0]
      items.push(
        check === undefined
          ? { ...group, id: key, type: "unchecked" }
          : {
              ...group,
              id: check.id,
              type: "checked",
              checks,
              reports: ordered.filter((entry) => hasBody(entry, "report"))
            }
      )
    }

    const boundaries = [...turnChecks].toSorted(([a], [b]) => a - b)
    const entries = sessionEntries.toSorted(
      (a, b) => a.session.turn - b.session.turn || a.cursor - b.cursor
    )
    let cursor = 0
    for (const [turn, checks] of boundaries) {
      let end = cursor
      while (end < entries.length && entries[end]!.session.turn <= turn) end++
      add(entries.slice(cursor, end), turn, checks)
      after = `turn:${turn}`
      cursor = end
    }
    const waiting = entries.slice(cursor).filter((entry) => entry.body.type === "decision")
    if (waiting.length > 0) add(waiting, waiting.at(-1)!.session.turn, [])
  }
  return items
    .filter(({ sessionId }) => ownsSession(sessionId))
    .toSorted((a, b) => b.cursor - a.cursor)
}

/** The session list's badge and the inbox count the same open sessions. */
export const sessionNeedsInput = (session: SessionSummary): boolean =>
  session.closedAt === undefined &&
  (session.state === "requires_action" ||
    session.pendingPermissions > 0 ||
    session.pendingQuestions > 0)

export function sessionInbox(sessions: Iterable<SessionSummary>): readonly SessionInboxItem[] {
  return Array.from(sessions)
    .filter(sessionNeedsInput)
    .toSorted((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .map((session) => ({ id: session.id, type: "session-input", sessionId: session.id, session }))
}

export interface InboxMembership {
  readonly memberId: MemberId
  readonly localMemberId?: MemberId | undefined
  readonly machines: Iterable<Pick<Machine, "id" | "memberId">>
}

/** Local sessions and those the Coordinator attributes to this member. */
export function inboxSessionIds(
  sessions: Iterable<SessionSummary>,
  attachments: Iterable<Pick<AttachmentRow, "attachment" | "detachedFrom">>,
  machineId?: MachineId,
  membership?: InboxMembership
) {
  const mine = new Set(
    membership === undefined
      ? []
      : Array.from(membership.machines)
          .filter(({ memberId }) => memberId === membership.memberId)
          .map(({ id }) => id)
  )
  const local = new Set(Array.from(sessions, ({ id }) => id))
  for (const { attachment, detachedFrom } of attachments) {
    const owner = attachment ?? detachedFrom
    if (owner === undefined) continue
    if (
      owner.machineId === machineId ||
      (owner.machineId === undefined
        ? membership !== undefined && membership.memberId === membership.localMemberId
        : mine.has(owner.machineId))
    )
      local.add(owner.sessionId)
  }
  return local
}

export function inbox(
  rows: Iterable<EntryRow>,
  sessions: Iterable<SessionSummary>,
  attachments: Iterable<Pick<AttachmentRow, "attachment" | "detachedFrom">> = [],
  machineId?: MachineId,
  membership?: InboxMembership
) {
  const summaries = Array.from(sessions)
  const local = inboxSessionIds(summaries, attachments, machineId, membership)
  const decisions = decisionInbox(rows, (id) => local.has(id))
  const requests = sessionInbox(summaries)
  return {
    decisions,
    requests,
    count: decisions.length + requests.length,
    decisionCount: decisions.length
  }
}
