import type { DecisionWriteState, EntryRow } from "@kunkodo/client"
import {
  type Entry,
  EventId,
  type Subscription,
  SubscriptionId,
  InvalidDecisionReference,
  PersonEntryInput,
  StoreError
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { entryId, workstreamId } from "../test/fakeCoordinator.ts"
import { now, sessionId } from "../test/fixtures.ts"
import {
  type DecisionEventRow,
  decisionEventsShown,
  eventLine,
  fieldProblems,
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

const decision = (n: number, choice: string): EntryRow => ({
  cursor: n,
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
    checkedTurn: { id: sessionId(1), turn: 1 },
    results: [{ decisionId: entryId(1), result: "unsupported", reason: "No test uses it." }],
    stale: [{ decisionId: entryId(2), verdict: "upended", reason: "Polling went to webhooks." }],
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
    expect(reasonText({ type: "unvouched_event" }, entryId(1), find)).toEqual({
      text: "It was written in a turn that held an event from someone the forge does not vouch for."
    })
    expect(reasonText({ type: "stale", checkId: entryId(9) }, entryId(2), find)).toEqual({
      text: "The checker found that a later turn upended it.",
      source: { id: entryId(9), name: "the check" },
      detail: "Polling went to webhooks."
    })
  })
})

describe("Tell the agent", () => {
  it("uses live subscriptions, even when another session subscribed to the decision", () => {
    const first = decision(1, "Cache reads")
    const other = decision(2, "Store the result")
    const follows: Subscription = {
      id: SubscriptionId.make("01a28005-0000-7000-8000-000000000001"),
      subscriber: { type: "session", sessionId: sessionId(2) },
      target: { type: "decision", decisionId: first.id, workstreamId: first.workstreamId },
      createdBy: first.author,
      createdAt: now
    }
    expect(tellAgentOffer([first, other], [follows], 3)).toEqual({ offered: true, sessions: 1 })
    // Every session that follows it is told, not only the one that wrote it.
    const added = {
      ...follows,
      id: SubscriptionId.make("01a28005-0000-7000-8000-000000000002"),
      subscriber: { type: "session", sessionId: sessionId(3) }
    } as const
    expect(tellAgentOffer([first], [follows, added], 3)).toEqual({ offered: true, sessions: 2 })
    expect(tellAgentOffer([other], [follows], 3)).toEqual({ offered: false })
    expect(
      tellAgentOffer(
        [first],
        [
          {
            ...follows,
            ended: { at: now, reason: "session_closed" }
          }
        ],
        3
      )
    ).toEqual({
      offered: false,
      note: "Its session is closed, so its agent cannot be told."
    })
    expect(
      tellAgentOffer(
        [first],
        [
          {
            ...follows,
            ended: { at: now, reason: "removed" }
          }
        ],
        3
      )
    ).toEqual({ offered: false })
  })

  it("keeps the offer undecided through the decision change until its subscription could be applied", () => {
    const entry = { ...decision(1, "Cache reads"), cursor: 10 }
    expect(tellAgentOffer([entry], [], 9)).toBeUndefined()
    expect(tellAgentOffer([entry], [], 10)).toBeUndefined()
    expect(tellAgentOffer([entry], [], 10, 11)).toBeUndefined()
    expect(tellAgentOffer([entry], [], 10, 10)).toEqual({ offered: false })
    expect(tellAgentOffer([entry], [], 11)).toEqual({ offered: false })
  })

  it("says what the Coordinator recorded about an event", () => {
    expect(eventLine({ type: "pending" })).toBe("Telling the agent…")
    expect(eventLine({ type: "delivered", at: now })).toBe("The agent was told.")
    expect(eventLine({ type: "undelivered", reason: "session_closed", at: now })).toBe(
      "The agent could not be told. Its session closed."
    )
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
    status,
    ...(status === "failed" ? { cause: new Error("x") } : {})
  }) as unknown as DecisionWriteState

describe("reviews under way", () => {
  it("counts every review under way of a decision, not only the latest", () => {
    const writes = [
      reviewWrite("a", [entryId(1)], "sent-but-unconfirmed"),
      reviewWrite("b", [entryId(1)], "failed")
    ]
    expect(reviewPending(writes, entryId(1))).toBe(true)
    expect(reviewPending(writes, entryId(2))).toBe(false)
  })
})

const eventRow = (
  n: number,
  session: number,
  delivery: DecisionEventRow["delivery"]
): DecisionEventRow => ({
  id: EventId.make(`01a28006-0000-7000-8000-${String(n).padStart(12, "0")}`),
  sessionId: sessionId(session),
  event: {
    type: "decision_disputed",
    workstreamId: workstreamId(1),
    decisionId: entryId(1),
    author: { type: "person", name: "Engineer" },
    reason: ""
  },
  createdAt: n,
  cursor: n,
  delivery
})

describe("events shown on a decision", () => {
  it("shows everything outstanding and the latest delivery per session", () => {
    const before = eventRow(1, 1, { type: "delivered", at: now })
    const notTold = eventRow(2, 1, { type: "undelivered", at: now, reason: "session_closed" })
    const told = eventRow(3, 2, { type: "delivered", at: now })
    expect(decisionEventsShown([told, before, notTold], entryId(1))).toEqual([notTold, told])
  })
})
