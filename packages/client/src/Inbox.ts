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
}

export type DecisionInboxItem = DecisionGroup &
  (
    | {
        readonly type: "report"
        readonly report: Row<"report">
        readonly checks: readonly Row<"check">[]
      }
    | { readonly type: "unreported" }
  )

export interface SessionInboxItem {
  readonly id: string
  readonly type: "session-input"
  readonly sessionId: SessionId
  readonly session: SessionSummary
}

export function decisionInbox(rows: Iterable<EntryRow>): readonly DecisionInboxItem[] {
  const entries = Array.from(rows).toSorted((a, b) => a.cursor - b.cursor)
  const states = deriveDecisionStates(entries)
  const checks = new Map<EntryId, Row<"check">[]>()
  const waiting = new Map<string, { sessionId: SessionId; decisions: InboxDecision[] }>()
  const reports: Array<DecisionGroup & { report: Row<"report"> }> = []

  for (const entry of entries) {
    if (hasBody(entry, "check")) {
      const before = checks.get(entry.body.reportId)
      if (before) before.push(entry)
      else checks.set(entry.body.reportId, [entry])
    }
    const sessionId = entry.session?.id
    if (sessionId === undefined) continue
    // A report covers the same workstream interval the checker was given.
    const key = `${entry.workstreamId}:${sessionId}`
    if (hasBody(entry, "report")) {
      const group = waiting.get(key)
      waiting.delete(key)
      if (group)
        reports.push({
          id: entry.id,
          sessionId,
          workstreamId: entry.workstreamId,
          report: entry,
          decisions: group.decisions,
          cursor: entry.cursor
        })
    } else if (hasBody(entry, "decision")) {
      const state = states.get(entry.id)
      if (!state?.needsReview) continue
      const group = waiting.get(key)
      const decision = { entry, state }
      if (group) group.decisions.push(decision)
      else waiting.set(key, { sessionId, decisions: [decision] })
    }
  }

  const items: DecisionInboxItem[] = reports.map(({ id, ...group }) => ({
    type: "report",
    id,
    ...group,
    checks: checks.get(group.report.id) ?? []
  }))
  for (const [key, { sessionId, decisions }] of waiting) {
    const last = decisions.at(-1)!.entry
    items.push({
      type: "unreported",
      id: key,
      sessionId,
      workstreamId: last.workstreamId,
      cursor: last.cursor,
      decisions
    })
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
