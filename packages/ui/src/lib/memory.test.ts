import type { QuestionEntry } from "@kunkodo/client"
import type { CreatedSession, QuestionRequestId, Session } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { question } from "../test/chatFixtures.ts"
import { now, session, sessionId } from "../test/fixtures.ts"
import { Keyed } from "./keyed.ts"
import { cleanMemory, forgetResolvedQuestions, outboxKey, questionDraftKey } from "./memory.ts"

const memory = () => ({
  drafts: new Keyed<unknown>(),
  created: new Keyed<Session>(),
  starts: new Keyed<Pick<CreatedSession, "id" | "workstream">>()
})

/** The fixture's question, as request `id`, opened at `cursor`. */
const asked = (id: string, cursor: number): QuestionEntry => ({
  ...question,
  id: `question:${id}`,
  cursor,
  request: { ...question.request, id: id as QuestionRequestId }
})

describe("cleanMemory", () => {
  it("forgets a closed session's prompt and answers, whatever page is open", () => {
    const kept = memory()
    kept.drafts.set(outboxKey(sessionId(1)), { text: "half" })
    kept.drafts.set(questionDraftKey(sessionId(1), "q"), { 0: { selected: [1], text: "" } })
    kept.drafts.set(outboxKey(sessionId(2)), { text: "other" })
    cleanMemory(kept, [session(1, { closedAt: now }), session(2)])
    expect(kept.drafts.keys()).toEqual([outboxKey(sessionId(2))])
  })

  it("forgets a created session once the list has its row", () => {
    const kept = memory()
    const { pendingPermissions: _p, pendingQuestions: _q, ...made } = session(5)
    kept.created.set(sessionId(5), made)
    cleanMemory(kept, [session(4)])
    expect(kept.created.get(sessionId(5))).toBeDefined()
    cleanMemory(kept, [session(4), session(5)])
    expect(kept.created.get(sessionId(5))).toBeUndefined()
  })

  it("keeps how a session started in a workstream until the session closes", () => {
    const kept = memory()
    kept.starts.set(sessionId(5), {
      id: sessionId(5),
      workstream: { type: "failed", reason: "unconfirmed" }
    })
    // The list bringing the session says nothing of the Coordinator's feed.
    cleanMemory(kept, [session(5)])
    expect(kept.starts.get(sessionId(5))).toBeDefined()
    cleanMemory(kept, [session(5, { closedAt: now })])
    expect(kept.starts.get(sessionId(5))).toBeUndefined()
  })
})

describe("a question's answers", () => {
  it("outlive a delayed list summary, and go only with their own request's resolution", () => {
    const kept = memory()
    const first = questionDraftKey(sessionId(1), "q11")
    const second = questionDraftKey(sessionId(1), "q13")
    // The list: one question waiting, as at cursor 11.
    cleanMemory(kept, [session(1, { pendingQuestions: 1, headCursor: 11 })])
    kept.drafts.set(first, { 0: { selected: [0], text: "" } })
    // The transcript: the first resolved at 12, another opened at 13.
    const transcript = [
      {
        ...asked("q11", 11),
        resolution: { outcome: { outcome: "cancelled" }, cursor: 12, timestamp: now }
      },
      asked("q13", 13)
    ] satisfies ReadonlyArray<QuestionEntry>
    forgetResolvedQuestions(kept.drafts, sessionId(1), transcript)
    expect(kept.drafts.get(first)).toBeUndefined()
    // The engineer answers the new one…
    kept.drafts.set(second, { 0: { selected: [1], text: "" } })
    // …and the list's summary as of cursor 12, nothing waiting, arrives late.
    cleanMemory(kept, [session(1, { pendingQuestions: 0, headCursor: 12 })])
    expect(kept.drafts.get(second)).toEqual({ 0: { selected: [1], text: "" } })
    forgetResolvedQuestions(kept.drafts, sessionId(1), transcript)
    expect(kept.drafts.get(second)).toBeDefined()
  })
})
