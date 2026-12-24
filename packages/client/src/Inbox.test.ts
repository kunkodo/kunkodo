import { EntryId, MachineId, MemberId, SessionId, WorkstreamId } from "@kunkodo/protocol"
import { expect, it } from "vitest"
import { inbox, inboxItemKey } from "./Inbox.ts"
import { summary } from "./test/FakeManager.ts"
import { sessionId } from "./test/Updates.ts"
import type { EntryRow } from "./WorkstreamCollections.ts"

const workstreamId = WorkstreamId.make("01a28002-0000-7000-8000-000000000001")
const otherWorkstream = WorkstreamId.make("01a28002-0000-7000-8000-000000000002")
const otherSession = SessionId.make("01a28001-0000-7000-8000-000000000002")
const localSessions = [summary, { ...summary, id: otherSession }]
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

it("groups checks by session and turn, even when a later turn wrote before the check arrived", () => {
  const first = row(1, decision(true))
  const second = row(2, decision(false), { session: { id: sessionId, turn: 2 } })
  const report = row(3, { type: "report", text: "First" }, { session: { id: sessionId, turn: 2 } })
  const next = row(4, decision(true), { session: { id: sessionId, turn: 3 } })
  const elsewhere = row(5, decision(true), { session: { id: otherSession, turn: 1 } })
  const moved = row(6, decision(true), { workstreamId: otherWorkstream })
  const check = row(7, {
    type: "check",
    checkedTurn: { id: sessionId, turn: 2 },
    undeclared: "",
    results: [{ decisionId: second.id, result: "unsupported", reason: "No evidence" }]
  })
  const entries = [first, second, report, next, elsewhere, moved]
  const waiting = inbox(entries, localSessions).decisions.find(
    (item) => item.decisions.length === 2
  )!
  expect(waiting).toMatchObject({ type: "unchecked", turn: 3 })
  const projection = inbox([check, ...entries.toReversed()], localSessions)
  expect(
    projection.decisions.map((item) => [
      item.type,
      item.cursor,
      item.decisions.map(({ entry }) => entry.cursor)
    ])
  ).toEqual([
    ["unchecked", 6, [6]],
    ["unchecked", 5, [5]],
    ["unchecked", 4, [4]],
    ["checked", 3, [1, 2]]
  ])
  const checked = projection.decisions.at(-1)!
  expect(inboxItemKey(checked)).toBe(inboxItemKey(waiting))
  expect(inboxItemKey(projection.decisions[2]!)).not.toBe(inboxItemKey(waiting))
  expect(checked).toMatchObject({
    checks: [check],
    reports: [report],
    decisions: [
      { state: { reviewReasons: [{ type: "agent_flag" }] } },
      { state: { reviewReasons: [{ type: "check", checkId: check.id }] } }
    ]
  })

  const review = row(
    8,
    { type: "review", verdict: "approve", targets: [first.id], text: "" },
    { author: { type: "person", name: "Engineer" } }
  )
  const remaining = inbox([...entries, check, review], localSessions).decisions.at(-1)!
  expect(remaining.decisions.map(({ entry }) => entry.id)).toEqual([second.id])
  expect(inboxItemKey(remaining)).toBe(inboxItemKey(checked))
  const supersede = row(
    9,
    { ...decision(false), supersedes: [second.id] },
    { author: { type: "person", name: "Engineer" } }
  )
  expect(
    inbox([...entries, check, review, supersede], localSessions).decisions.map(
      ({ cursor }) => cursor
    )
  ).toEqual([6, 5, 4])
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

it("omits checked turns with no decisions to review", () => {
  const report = row(2, { type: "report", text: "Changes" })
  const check = row(3, {
    type: "check",
    checkedTurn: { id: sessionId, turn: 1 },
    results: [],
    undeclared: "New dependency"
  })
  expect(inbox([row(1, decision(false)), report, check], localSessions).decisions).toEqual([])
  expect(inbox([row(1, decision(true)), report, check], localSessions).decisions).toMatchObject([
    { reports: [report], checks: [check] }
  ])
})

it("keeps the open interval's draft key when a later turn check closes it", () => {
  const report = row(2, { type: "report", text: "Research" })
  const firstCheck = row(3, {
    type: "check",
    checkedTurn: { id: sessionId, turn: 1 },
    results: [],
    undeclared: ""
  })
  const decisionOfTurn = row(4, decision(true), { session: { id: sessionId, turn: 2 } })
  const entries = [row(1, decision(true)), report, firstCheck, decisionOfTurn]
  const check = row(5, {
    type: "check",
    checkedTurn: { id: sessionId, turn: 2 },
    results: [],
    undeclared: ""
  })
  const before = inbox(entries, localSessions).decisions
  const after = inbox([...entries, check], localSessions).decisions
  expect(after.map((item) => item.decisions.map(({ entry }) => entry.id))).toEqual([
    [decisionOfTurn.id],
    [entryId(1)]
  ])
  expect(after.map(inboxItemKey)).toEqual(before.map(inboxItemKey))
})

it("groups open stale reviews under the turn that upended them without duplicating decisions", () => {
  const person = { type: "person", name: "Engineer" } as const
  const first: EntryRow = {
    id: entryId(1),
    cursor: 1,
    workstreamId,
    body: decision(false),
    author: person,
    createdAt: 998
  }
  const second = row(2, decision(true), { author: person })
  const holds = row(3, decision(false), { author: person })
  const declared = row(4, decision(true), { session: { id: otherSession, turn: 7 } })
  const turn = { id: otherSession, turn: 8 }
  const upended = (id: typeof first.id) =>
    ({ decisionId: id, verdict: "upended", reason: "The turn changed the design" }) as const
  const check = row(5, {
    type: "check",
    checkedTurn: turn,
    results: [],
    undeclared: "",
    stale: [upended(first.id), { decisionId: holds.id, verdict: "holds", reason: "Refactor" }]
  })
  const laterCheck = row(6, {
    type: "check",
    checkedTurn: turn,
    results: [],
    undeclared: "",
    stale: [upended(second.id), upended(declared.id)]
  })
  const entries = [laterCheck, check, declared, holds, second, first]
  const projection = inbox(entries, localSessions)
  expect(projection).toMatchObject({ count: 2, decisionCount: 2 })
  const [stale, waiting] = projection.decisions
  expect(stale).toMatchObject({
    type: "stale",
    sessionId: otherSession,
    turn: 8,
    cursor: 6,
    checks: [check, laterCheck],
    decisions: [
      {
        entry: first,
        state: { status: "stale", reviewReasons: [{ type: "stale", checkId: check.id }] }
      },
      {
        entry: second,
        state: { status: "stale", reviewReasons: [{ type: "stale", checkId: laterCheck.id }] }
      }
    ]
  })
  expect(waiting).toMatchObject({ type: "unchecked", decisions: [{ entry: declared }] })

  const review = row(
    7,
    {
      type: "review",
      verdict: "approve",
      targets: [second.id],
      text: ""
    },
    { author: person }
  )
  const remaining = inbox([...entries, review], localSessions).decisions[0]!
  expect(remaining.decisions.map(({ entry }) => entry.id)).toEqual([first.id])
  expect(inboxItemKey(remaining)).toBe(inboxItemKey(stale!))
  const dispute = row(
    8,
    {
      type: "review",
      verdict: "dispute",
      targets: [first.id],
      text: ""
    },
    { author: person }
  )
  expect(inbox([...entries, review, dispute], localSessions).decisions).toEqual([waiting])
})

it("carries an open unsupported check into the stale item", () => {
  const original = row(1, decision(false), { author: { type: "person", name: "Engineer" } })
  const unsupported = row(2, {
    type: "check",
    checkedTurn: { id: sessionId, turn: 1 },
    undeclared: "",
    results: [{ decisionId: original.id, result: "unsupported", reason: "Missing evidence" }]
  })
  const upended = row(3, {
    type: "check",
    checkedTurn: { id: otherSession, turn: 2 },
    undeclared: "",
    results: [],
    stale: [
      { decisionId: original.id, verdict: "upended", reason: "Replaced in the implementation" }
    ]
  })
  expect(inbox([original, unsupported, upended], localSessions).decisions).toMatchObject([
    { type: "stale", sessionId: otherSession, turn: 2, checks: [unsupported, upended] }
  ])
})

it("moves the stale review to an agent's replacement and clears it on approval", () => {
  const person = { type: "person", name: "Engineer" } as const
  const original = row(1, decision(false), { author: person })
  const check = row(2, {
    type: "check",
    checkedTurn: { id: otherSession, turn: 2 },
    undeclared: "",
    results: [],
    stale: [
      { decisionId: original.id, verdict: "upended", reason: "Replaced in the implementation" }
    ]
  })
  const replacement = row(
    3,
    { ...decision(false), supersedes: [original.id] },
    {
      session: { id: otherSession, turn: 3 }
    }
  )
  const approve = row(
    4,
    {
      type: "review",
      verdict: "approve",
      targets: [replacement.id],
      text: ""
    },
    { author: person }
  )
  const entries = [original, check, replacement]
  expect(inbox(entries, localSessions).decisions).toMatchObject([
    {
      type: "unchecked",
      decisions: [
        {
          entry: replacement,
          state: {
            reviewReasons: [{ type: "agent_supersede", decisionId: original.id }]
          }
        }
      ]
    }
  ])
  expect(inbox([...entries, approve], localSessions).decisions).toEqual([])
})

it("keeps a teammate’s session out of the inbox and its count", () => {
  const local = row(1, decision(true))
  const teammate = row(2, decision(true), { session: { id: otherSession, turn: 1 } })
  expect(inbox([local, teammate], [summary])).toMatchObject({
    count: 1,
    decisionCount: 1,
    decisions: [{ sessionId }]
  })
})

it("includes decisions from my other machines and excludes teammates’ decisions", () => {
  const current = MachineId.make("01a28004-0000-7000-8000-000000000001")
  const laptop = MachineId.make("01a28004-0000-7000-8000-000000000002")
  const teammateMachine = MachineId.make("01a28004-0000-7000-8000-000000000003")
  const memberId = MemberId.make("01a28005-0000-7000-8000-000000000001")
  const teammate = MemberId.make("01a28005-0000-7000-8000-000000000002")
  const attachments = [
    { attachment: { sessionId, workstreamId, attachedAt: 0, machineId: laptop } },
    {
      attachment: {
        sessionId: otherSession,
        workstreamId,
        attachedAt: 0,
        machineId: teammateMachine
      }
    }
  ]
  const rows = [
    row(1, decision(true)),
    row(2, decision(true), { session: { id: otherSession, turn: 1 } })
  ]
  const membership = {
    memberId,
    machines: [
      { id: laptop, memberId },
      { id: teammateMachine, memberId: teammate }
    ]
  }
  const detached = [
    { attachment: null, detachedFrom: { sessionId, machineId: laptop } },
    { attachment: null, detachedFrom: { sessionId: otherSession, machineId: teammateMachine } }
  ]
  for (const from of [attachments, detached]) {
    expect(inbox(rows, [], from, current, membership)).toMatchObject({
      count: 1,
      requests: [],
      decisions: [{ sessionId }]
    })
  }
})

it("keeps local inputs and decisions from a session with an earlier enrolment", () => {
  const earlier = MachineId.make("01a28004-0000-7000-8000-000000000001")
  const current = MachineId.make("01a28004-0000-7000-8000-000000000002")
  const attachments = [
    { attachment: { sessionId, workstreamId, attachedAt: 0, machineId: earlier } }
  ]
  expect(
    inbox([row(1, decision(true))], [{ ...summary, pendingPermissions: 1 }], attachments, current)
  ).toMatchObject({ count: 2, requests: [{ sessionId }], decisions: [{ sessionId }] })
})
