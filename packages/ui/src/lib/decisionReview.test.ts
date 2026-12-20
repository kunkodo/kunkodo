import type { DecisionEventState, DecisionWriteState, EntryRow } from "@kunkodo/client"
import {
  type Entry,
  InvalidDecisionReference,
  PersonEntryInput,
  StoreError
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { entryId, workstreamId } from "../test/fakeCoordinator.ts"
import { now, sessionId } from "../test/fixtures.ts"
import {
  decisionEventsShown,
  eventLine,
  fieldProblems,
  inboxItemKey,
  retryBlock,
  reviewPending,
  reasonText,
  tellAgentOffer,
  writeFailure
} from "./decisionReview.ts"

/** A workstream action that failed, as the client rejects with it. */
const failed = (cause: unknown, outcome = "rejected") => ({
  _tag: "WorkstreamActionFailed",
  outcome,
  cause
})

const decision = (n: number, choice: string): Entry => ({
  id: entryId(n),
  workstreamId: workstreamId(1),
  author: { type: "agent", name: "Codex" },
  session: { id: sessionId(1), turn: 1 },
  createdAt: now,
  body: {
    type: "decision",
    choice,
    optionsRejected: "",
    rationale: "Because.",
    authority: "own-call",
    needsReview: true,
    supersedes: [],
    links: []
  }
})

const check: Entry = {
  id: entryId(9),
  workstreamId: workstreamId(1),
  author: { type: "agent", name: "Codex" },
  createdAt: now,
  body: {
    type: "check",
    reportId: entryId(8),
    results: [{ decisionId: entryId(1), result: "unsupported", reason: "No test uses it." }],
    undeclared: ""
  }
}

const find = (id: string) =>
  [decision(1, "Cache reads"), decision(2, "Poll\nevery second"), check].find(
    (entry) => entry.id === id
  )

describe("review reasons", () => {
  it("says each reason, with the check's words and the decision superseded", () => {
    expect(reasonText({ type: "agent_flag" }, entryId(1), find)).toEqual({
      text: "The agent asked for review."
    })
    expect(reasonText({ type: "check", checkId: entryId(9) }, entryId(1), find)).toEqual({
      text: "The checker could not corroborate it.",
      source: { id: entryId(9), name: "the check" },
      detail: "No test uses it."
    })
    expect(
      reasonText({ type: "agent_supersede", decisionId: entryId(2) }, entryId(3), find)
    ).toEqual({
      text: "An agent superseded a decision you had approved:",
      source: { id: entryId(2), name: "Poll" }
    })
  })
})

describe("Tell the agent", () => {
  it("is offered where one agent can be told, and says why the others are not", () => {
    expect(tellAgentOffer([undefined])).toEqual({ offered: true })
    expect(tellAgentOffer(["no-session"])).toEqual({ offered: false })
    expect(tellAgentOffer(["session-closed"])).toEqual({
      offered: false,
      note: "Its session is closed, so its agent cannot be told."
    })
    expect(tellAgentOffer([undefined, "session-closed", "checker-session"])).toEqual({
      offered: true,
      note: "1 of these sessions are closed: their agents cannot be told. A checker wrote 1 of these: no agent is told of those."
    })
  })

  it("says what became of an event", () => {
    const base = {
      writeKey: "k",
      event: {
        type: "decision_disputed",
        decisionId: entryId(1),
        workstreamId: workstreamId(1),
        author: { type: "person", name: "Engineer" },
        reason: ""
      }
    } as const
    expect(eventLine({ ...base, status: "confirmed" } as DecisionEventState)).toBe(
      "The agent was told."
    )
    expect(
      eventLine({ ...base, status: "skipped", reason: "session-closed" } as DecisionEventState)
    ).toBe("The agent was not told: its session is closed.")
  })
})

describe("write failures", () => {
  it("offers Retry where sending again could help, never for a definite refusal", () => {
    expect(writeFailure(failed(new StoreError({ message: "locked" }))).retry).toBe(true)
    expect(
      writeFailure(
        failed(new InvalidDecisionReference({ entryId: entryId(1), problem: "missing" }))
      ).retry
    ).toBe(false)
    expect(writeFailure(new Error("never sent")).retry).toBe(true)
  })
})

describe("field problems", () => {
  it("words each field's problem from what the form held, never the schema's message", () => {
    let cause: unknown
    try {
      Schema.encodeUnknownSync(Schema.Struct({ entry: PersonEntryInput }), { errors: "all" })({
        entry: {
          type: "decision",
          choice: "",
          rationale: "",
          optionsRejected: "",
          authority: "own-call",
          needsReview: false,
          supersedes: [],
          links: [{ kind: "url", target: "docs/a.md" }]
        }
      })
    } catch (error) {
      cause = error
    }
    const problems = fieldProblems(failed(cause, "invalid"), {
      choice: "",
      rationale: "",
      linkRows: [2]
    })
    expect(problems.map(({ message }) => message)).toEqual([
      "Write the choice: what was decided.",
      "Write the rationale: why it was decided.",
      "Link 3: the address does not fit the kind chosen. A web page, pull request, issue or commit needs an http or https address; a workstream or an entry, its id."
    ])
    expect(problems.find(({ field }) => field === "links")?.index).toBe(2)
  })
})

/** A review the client keeps, in the state given. */
const reviewWrite = (key: string, targets: string[], status: string) =>
  ({
    input: {
      idempotencyKey: key,
      workstreamId: workstreamId(1),
      entry: { type: "review", verdict: "approve", targets, text: "" }
    },
    tellAgent: true,
    status,
    ...(status === "failed" ? { cause: new Error("x") } : {})
  }) as unknown as DecisionWriteState

describe("Retry of a review", () => {
  it("waits for a review of the same decisions under way, and never undoes a newer one", () => {
    const refused = reviewWrite("a", [entryId(1), entryId(2)], "failed")
    expect(retryBlock([refused], refused)).toBeUndefined()
    expect(
      retryBlock([refused, reviewWrite("b", [entryId(3)], "confirmed")], refused)
    ).toBeUndefined()
    expect(retryBlock([refused, reviewWrite("b", [entryId(1)], "confirmed")], refused)).toMatch(
      /reviewed some of these decisions since/
    )
    // An older one under way blocks it too.
    expect(retryBlock([reviewWrite("b", [entryId(2)], "sending"), refused], refused)).toMatch(
      /under way/
    )
  })

  it("counts every review under way of a decision, not only the latest", () => {
    const writes = [
      reviewWrite("a", [entryId(1)], "sent-but-unconfirmed"),
      reviewWrite("b", [entryId(1)], "failed")
    ]
    expect(reviewPending(writes, entryId(1))).toBe(true)
    expect(reviewPending(writes, entryId(2))).toBe(false)
  })
})

/** An event the client keeps for decision `n`, in the state given. */
const eventState = (key: string, status: string, n = 1) =>
  ({
    writeKey: key,
    event: { type: "decision_disputed", decisionId: entryId(n) },
    status
  }) as unknown as DecisionEventState

describe("events shown on a decision", () => {
  it("keeps every outstanding event, whichever write came after it", () => {
    const notTold = eventState("a", "failed")
    const told = eventState("b", "confirmed")
    expect(decisionEventsShown([notTold, told, eventState("c", "failed", 2)], entryId(1))).toEqual([
      notTold,
      told
    ])
    expect(decisionEventsShown([told, notTold], entryId(1))).toEqual([notTold])
  })
})

/** A report of session 1 at `cursor`. */
const reportAt = (n: number, cursor: number) =>
  ({
    id: entryId(n),
    cursor,
    workstreamId: workstreamId(1),
    session: { id: sessionId(1), turn: 1 },
    body: { type: "report", text: "Done." }
  }) as unknown as EntryRow

/** An inbox item of session 1 whose first decision is at `cursor`. */
const itemAt = (cursor: number) =>
  ({
    sessionId: sessionId(1),
    workstreamId: workstreamId(1),
    decisions: [{ entry: { cursor } }]
  }) as unknown as Parameters<typeof inboxItemKey>[0]

describe("inbox item keys", () => {
  it("are the same before and after the session's report, and new after it", () => {
    const before = inboxItemKey(itemAt(5), [reportAt(1, 2)])
    expect(inboxItemKey(itemAt(5), [reportAt(1, 2), reportAt(9, 7)])).toBe(before)
    expect(inboxItemKey(itemAt(8), [reportAt(1, 2), reportAt(9, 7)])).not.toBe(before)
  })
})
