import { EntryId, SessionId, WorkstreamId } from "@kunkodo/protocol"
import { expect, it } from "vitest"
import { inbox } from "./Inbox.ts"
import { summary } from "./test/FakeManager.ts"
import { sessionId } from "./test/Updates.ts"
import type { EntryRow } from "./WorkstreamCollections.ts"

const workstreamId = WorkstreamId.make("01a28002-0000-7000-8000-000000000001")
const otherWorkstream = WorkstreamId.make("01a28002-0000-7000-8000-000000000002")
const otherSession = SessionId.make("01a28001-0000-7000-8000-000000000002")
const entryId = (cursor: number) =>
  EntryId.make(`01a28003-0000-7000-8000-${String(cursor).padStart(12, "0")}`)

function row(cursor: number, body: EntryRow["body"], fields: Partial<EntryRow> = {}): EntryRow {
  return {
    id: entryId(cursor),
    cursor,
    body,
    workstreamId,
    session: { id: sessionId, turn: 1 },
    author: { type: "agent", name: "Codex" },
    createdAt: 999 - cursor,
    ...fields
  }
}

const decision = (needsReview: boolean) =>
  ({
    type: "decision",
    choice: "Choose",
    rationale: "Because",
    optionsRejected: "",
    authority: "own-call",
    needsReview,
    supersedes: [],
    links: []
  }) as const

it("groups open reasons by report interval and keeps subsequent decisions under the session", () => {
  const entries = [
    row(1, decision(true)),
    row(2, decision(false)),
    row(3, { type: "report", text: "First" }),
    row(4, decision(true)),
    row(5, decision(true), { session: { id: otherSession, turn: 1 } }),
    row(6, { type: "report", text: "Second" }),
    row(7, {
      type: "check",
      reportId: entryId(3),
      undeclared: "",
      results: [{ decisionId: entryId(2), result: "unsupported", reason: "No evidence" }]
    }),
    row(8, {
      type: "check",
      reportId: entryId(3),
      undeclared: "",
      results: [{ decisionId: entryId(1), result: "corroborated", reason: "Verified" }]
    }),
    row(9, decision(true)),
    row(10, { type: "report", text: "A report after moving" }, { workstreamId: otherWorkstream })
  ]
  const pending = inbox(entries.toReversed(), [])
  expect(
    pending.decisions.map((item) => [
      item.type,
      item.cursor,
      item.decisions.map(({ entry }) => entry.cursor)
    ])
  ).toEqual([
    ["unreported", 9, [9]],
    ["report", 6, [4]],
    ["unreported", 5, [5]],
    ["report", 3, [1, 2]]
  ])
  expect(pending.decisions.at(-1)).toMatchObject({
    checks: [{ id: entryId(7) }, { id: entryId(8) }],
    decisions: [
      { state: { reviewReasons: [{ type: "agent_flag" }] } },
      { state: { reviewReasons: [{ type: "check", checkId: entryId(7) }] } }
    ]
  })

  const review = row(
    11,
    { type: "review", verdict: "approve", targets: [entryId(1)], text: "" },
    { author: { type: "person", name: "Engineer" } }
  )
  expect(
    inbox([...entries, review], [])
      .decisions.at(-1)
      ?.decisions.map(({ entry }) => entry.id)
  ).toEqual([entryId(2)])
  const supersede = row(
    12,
    { ...decision(false), supersedes: [entryId(2)] },
    { author: { type: "person", name: "Engineer" } }
  )
  expect(inbox([...entries, review, supersede], []).decisions.map(({ cursor }) => cursor)).toEqual([
    9, 6, 5
  ])
})

it("counts one link per session needing input, including a state-only request", () => {
  const closed = SessionId.make("01a28001-0000-7000-8000-000000000003")
  const projection = inbox(
    [row(1, decision(true))],
    [
      { ...summary, pendingPermissions: 2, pendingQuestions: 1 },
      { ...summary, id: otherSession, state: "requires_action" },
      { ...summary, id: closed, state: "requires_action", pendingQuestions: 4, closedAt: 2 }
    ]
  )
  expect(projection).toMatchObject({ count: 3, decisionCount: 1 })
  expect(projection.requests).toMatchObject([
    { type: "session-input", sessionId, session: { pendingPermissions: 2, pendingQuestions: 1 } },
    {
      type: "session-input",
      sessionId: otherSession,
      session: { pendingPermissions: 0, pendingQuestions: 0 }
    }
  ])
})

it("includes undeclared findings only when their report has a decision to review", () => {
  const report = row(2, { type: "report", text: "Changes" })
  const check = row(3, {
    type: "check",
    reportId: report.id,
    results: [],
    undeclared: "New dependency"
  })
  expect(inbox([row(1, decision(false)), report, check], []).decisions).toEqual([])
  expect(inbox([row(1, decision(true)), report, check], []).decisions).toMatchObject([
    { report, checks: [check] }
  ])
})
