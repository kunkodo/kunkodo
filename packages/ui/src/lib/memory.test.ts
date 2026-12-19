import type { Session } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import { now, session, sessionId } from "../test/fixtures.ts"
import { Keyed } from "./keyed.ts"
import { cleanMemory, outboxKey, questionDraftKey } from "./memory.ts"

const memory = () => ({ drafts: new Keyed<unknown>(), created: new Keyed<Session>() })

describe("cleanMemory", () => {
  it("forgets a closed session's prompt and answers, whatever page is open", () => {
    const kept = memory()
    kept.drafts.set(outboxKey(sessionId(1)), { text: "half" })
    kept.drafts.set(questionDraftKey(sessionId(1), "q"), { 0: { selected: [1], text: "" } })
    kept.drafts.set(outboxKey(sessionId(2)), { text: "other" })
    cleanMemory(kept, [session(1, { closedAt: now }), session(2)], new Map())
    expect(kept.drafts.keys()).toEqual([outboxKey(sessionId(2))])
  })

  it("forgets a session's answers once its last question is resolved, not while the list lags", () => {
    const kept = memory()
    const key = questionDraftKey(sessionId(1), "q")
    kept.drafts.set(key, { 0: { selected: [1], text: "" } })
    // The list has not counted the question yet.
    let counts = cleanMemory(kept, [session(1, { pendingQuestions: 0 })], new Map())
    expect(kept.drafts.get(key)).toBeDefined()
    counts = cleanMemory(kept, [session(1, { pendingQuestions: 1 })], counts)
    expect(kept.drafts.get(key)).toBeDefined()
    cleanMemory(kept, [session(1, { pendingQuestions: 0 })], counts)
    expect(kept.drafts.get(key)).toBeUndefined()
  })

  it("forgets a created session once the list has its row", () => {
    const kept = memory()
    const { pendingPermissions: _p, pendingQuestions: _q, ...made } = session(5)
    kept.created.set(sessionId(5), made)
    cleanMemory(kept, [session(4)], new Map())
    expect(kept.created.get(sessionId(5))).toBeDefined()
    cleanMemory(kept, [session(4), session(5)], new Map())
    expect(kept.created.get(sessionId(5))).toBeUndefined()
  })
})
