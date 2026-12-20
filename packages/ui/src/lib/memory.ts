import type { TranscriptEntry } from "@kunkodo/client"
import type { CreatedSession, Session, SessionSummary } from "@kunkodo/protocol"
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
  readonly starts: Keyed<Pick<CreatedSession, "id" | "workstream">>
}

/**
 * Forgets what the page kept that the session list says is over, whether or
 * not its page is open: everything of a closed session (its prompt box, the
 * answers begun for its questions, and how it started in a workstream), and a
 * created session once the list
 * has its row. Nothing is inferred from the list's counts, which can lag the
 * transcript: a question's answers go only with its own resolution
 * (`forgetResolvedQuestions`) or with its session.
 */
export const cleanMemory = (memory: Memory, sessions: ReadonlyArray<SessionSummary>): void => {
  for (const session of sessions) {
    memory.created.set(session.id, undefined)
    if (session.closedAt === undefined) continue
    memory.starts.set(session.id, undefined)
    memory.drafts.set(outboxKey(session.id), undefined)
    const prefix = `question:${session.id}:`
    for (const key of memory.drafts.keys())
      if (key.startsWith(prefix)) memory.drafts.set(key, undefined)
  }
}

/**
 * Forgets the answers begun for each question that the transcript shows
 * resolved. Only a request's own resolution counts; a question not seen
 * resolved keeps its answers.
 */
export const forgetResolvedQuestions = (
  drafts: Keyed<unknown>,
  sessionId: string,
  entries: ReadonlyArray<TranscriptEntry>
): void => {
  for (const entry of entries)
    if (entry.type === "question" && entry.resolution !== undefined)
      drafts.set(questionDraftKey(sessionId, entry.request.id), undefined)
}
