import type { Session, SessionSummary } from "@kunkodo/protocol"
import type { Keyed } from "./keyed.ts"

/** Where a session's prompt box is kept (`Composer`). */
export const outboxKey = (sessionId: string) => `prompt:${sessionId}`

/** Where a question card's answers are kept (`QuestionCard`). */
export const questionDraftKey = (sessionId: string, requestId: string) =>
  `question:${sessionId}:${requestId}`

/** The page's memory as `cleanMemory` needs it. */
export interface Memory {
  readonly drafts: Keyed<unknown>
  readonly created: Keyed<Session>
}

/**
 * Forgets what the page kept that the session list says is over, whether or
 * not its page is open: a closed session's prompt, the answers begun for the
 * questions of a session that has none waiting any more, and a created
 * session once the list has its row. A session's questions are forgotten
 * when its count of waiting questions falls to zero, not while it is zero:
 * the list can lag behind a question that has just come. Returns the counts,
 * for the next call.
 */
export const cleanMemory = (
  memory: Memory,
  sessions: ReadonlyArray<SessionSummary>,
  waitingBefore: ReadonlyMap<string, number>
): ReadonlyMap<string, number> => {
  const waiting = new Map<string, number>()
  for (const session of sessions) {
    waiting.set(session.id, session.pendingQuestions)
    memory.created.set(session.id, undefined)
    if (session.closedAt !== undefined) memory.drafts.set(outboxKey(session.id), undefined)
    const before = waitingBefore.get(session.id) ?? 0
    if (session.closedAt !== undefined || (before > 0 && session.pendingQuestions === 0)) {
      const prefix = `question:${session.id}:`
      for (const key of memory.drafts.keys())
        if (key.startsWith(prefix)) memory.drafts.set(key, undefined)
    }
  }
  return waiting
}
