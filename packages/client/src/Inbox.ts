import {
  deriveDecisionStates,
  type DecisionState,
  type Entry,
  type EntryBody,
  type EntryId,
  type SessionId,
  type SessionSummary
} from "@kunkodo/protocol"
import type { EntryRow } from "./WorkstreamCollections.ts"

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
  readonly after: string
}

export type DecisionInboxItem = DecisionGroup &
  (
    | {
        readonly type: "checked"
        readonly reports: readonly Row<"report">[]
        readonly checks: readonly Row<"check">[]
      }
    | { readonly type: "unchecked" }
  )

/** The open interval and the check that closes it share this key. */
export const inboxItemKey = (
  item: Pick<DecisionInboxItem, "sessionId" | "workstreamId" | "after">
) => `${item.workstreamId}:${item.sessionId}:after:${item.after}`

export interface SessionInboxItem {
  readonly id: string
  readonly type: "session-input"
  readonly sessionId: SessionId
  readonly session: SessionSummary
}

export function decisionInbox(rows: Iterable<EntryRow>): readonly DecisionInboxItem[] {
  const orderedRows = Array.from(rows).toSorted((a, b) => a.cursor - b.cursor)
  const states = deriveDecisionStates(orderedRows)
  const legacy = new Map<EntryId, Row<"check">[]>()
  type Group = {
    readonly workstreamId: Entry["workstreamId"]
    readonly sessionId: SessionId
    readonly entries: Array<EntryRow & { readonly session: NonNullable<Entry["session"]> }>
    readonly checks: Map<number, Row<"check">[]>
  }
  const groups = new Map<string, Group>()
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
      const { checkedTurn, reportId } = entry.body
      if (checkedTurn !== undefined) {
        const { checks } = groupOf(entry.workstreamId, checkedTurn.id)
        const at = checks.get(checkedTurn.turn)
        if (at) at.push(entry)
        else checks.set(checkedTurn.turn, [entry])
      } else if (reportId !== undefined) {
        const at = legacy.get(reportId)
        if (at) at.push(entry)
        else legacy.set(reportId, [entry])
      }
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
        return hasBody(entry, "decision") && state?.needsReview ? [{ entry, state }] : []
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
    const firstTurn = boundaries[0]?.[0] ?? Infinity
    let start = 0
    // Historical checks close on the report's cursor, including when the
    // first turn check closes a later interval.
    for (const [index, report] of sessionEntries.entries()) {
      const checks = legacy.get(report.id)
      if (checks === undefined || report.session.turn >= firstTurn) continue
      add(sessionEntries.slice(start, index + 1), report.session.turn, checks)
      after = report.id
      start = index + 1
    }

    const entries = sessionEntries
      .slice(start)
      .toSorted((a, b) => a.session.turn - b.session.turn || a.cursor - b.cursor)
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
  return items.toSorted((a, b) => b.cursor - a.cursor)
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

export function inbox(rows: Iterable<EntryRow>, sessions: Iterable<SessionSummary>) {
  const decisions = decisionInbox(rows)
  const requests = sessionInbox(sessions)
  return {
    decisions,
    requests,
    count: decisions.length + requests.length,
    decisionCount: decisions.length
  }
}
