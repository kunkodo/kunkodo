// Workstreams and their entries as the Coordinator sends them, for stories only.
import { type Attachment, type Entry, makeLink, type SessionId } from "@kunkodo/protocol"
import { entryId, workstream, workstreamId } from "./fakeCoordinator.ts"
import { now, sessionId } from "./fixtures.ts"

export const coreWorkstream = workstream(1, {
  title: "Workstream Coordinator core",
  brief:
    "Build the **Workstream Coordinator**: workstreams, their log of entries, and the sessions in them.\n\nAgents write through the Agent Manager's MCP server.",
  stage: "active",
  links: [
    makeLink({ target: "https://github.com/kunkodo/kunkodo/pull/5", label: "Pull request" }),
    makeLink({ target: "docs/workstreams/workstream-coordinator-core/workstream.md" })
  ]
})

/** Workstreams in every stage, as the sidebar groups them. */
export const workstreams = [
  coreWorkstream,
  workstream(2, { title: "Desktop packaging", stage: "active", updatedAt: now - 60_000 }),
  workstream(3, { title: "Inbox and checker", stage: "backlog" }),
  workstream(4, { title: "Team Coordinator on Postgres", stage: "backlog" }),
  workstream(5, { title: "Agent Manager core", stage: "done" }),
  workstream(6, { title: "Repository scaffolding", stage: "done" })
]

const codex = { type: "agent", name: "Codex" } as const
const claude = { type: "agent", name: "Claude" } as const
const engineer = { type: "person", name: "Engineer" } as const

const decision = (
  n: number,
  fields: {
    readonly choice: string
    readonly author?: Entry["author"]
    readonly needsReview?: boolean
    readonly supersedes?: ReadonlyArray<number>
    readonly session?: { readonly id: SessionId; readonly turn: number }
  }
): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author: fields.author ?? codex,
  ...(fields.session === undefined ? {} : { session: fields.session }),
  createdAt: now - 3_600_000 + n * 60_000,
  body: {
    type: "decision",
    choice: fields.choice,
    optionsRejected: "- **A column per status:** a second record that can disagree with the log.",
    rationale: "One pure function, shared by the server, the agents' tools and the UI.",
    authority: "own-call",
    needsReview: fields.needsReview ?? false,
    supersedes: (fields.supersedes ?? []).map(entryId),
    links: []
  }
})

const text = (
  n: number,
  type: "note" | "report",
  body: string,
  author: Entry["author"],
  session?: { readonly id: SessionId; readonly turn: number }
): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author,
  ...(session === undefined ? {} : { session }),
  createdAt: now - 3_600_000 + n * 60_000,
  body: { type, text: body }
})

const review = (n: number, verdict: "approve" | "dispute", target: number, body = ""): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author: engineer,
  createdAt: now - 3_600_000 + n * 60_000,
  body: { type: "review", verdict, targets: [entryId(target)], text: body }
})

/**
 * The core workstream's log: a note and a report, a decision in each status,
 * one that still needs review, one superseded, and the engineer's reviews.
 */
export const coreEntries: ReadonlyArray<Entry> = [
  text(1, "note", "The change log is gapless from 1.", codex, { id: sessionId(1), turn: 2 }),
  decision(2, {
    choice: "Derive each decision's status from the log",
    needsReview: true,
    session: { id: sessionId(1), turn: 3 }
  }),
  decision(3, {
    choice: "Keep millisecond timestamps",
    author: claude,
    session: { id: sessionId(9), turn: 1 }
  }),
  review(4, "approve", 3),
  decision(5, {
    choice: "Store reviews in their own table",
    session: { id: sessionId(1), turn: 4 }
  }),
  review(6, "dispute", 5, "Reviews are entries like any other."),
  decision(7, { choice: "Poll the Coordinator every second" }),
  decision(8, { choice: "Follow the Coordinator's change feed", supersedes: [7] }),
  text(9, "report", "Step 3 is done: the store and its migrations.", codex, {
    id: sessionId(1),
    turn: 5
  })
]

const check = (
  n: number,
  turn: number,
  results: ReadonlyArray<{
    readonly decision: number
    readonly result: string
    readonly reason: string
  }>,
  undeclared: string
): Entry => ({
  id: entryId(n),
  workstreamId: coreWorkstream.id,
  author: codex,
  session: { id: sessionId(20), turn: 1 },
  createdAt: now - 3_600_000 + n * 60_000,
  body: {
    type: "check",
    checkedTurn: { id: sessionId(1), turn },
    results: results.map(({ decision: id, result, reason }) => ({
      decisionId: entryId(id),
      result,
      reason
    })),
    undeclared
  }
})

/** The checker session that checked turn 7: read-only, and closed once it wrote its check. */
export const checkerSession = {
  id: sessionId(20),
  title: "Check of Step 4",
  agent: "codex",
  closedAt: now - 1_000_000,
  checker: {
    turn: 7,
    reportingSessionId: sessionId(1),
    workstreamId: workstreamId(1)
  }
} as const

/**
 * After the core log, another report of session 1 with its two decisions and
 * a checker's check of it: one decision not corroborated, one that
 * supersedes a decision the engineer approved, and a finding no decision
 * declares. Then a decision flagged by session 2, which has not reported yet.
 */
export const checkedEntries: ReadonlyArray<Entry> = [
  ...coreEntries,
  check(
    19,
    5,
    [
      { decision: 2, result: "corroborated", reason: "The tests derive status from the log." },
      { decision: 5, result: "corroborated", reason: "The earlier work was reviewed." }
    ],
    ""
  ),
  decision(10, {
    choice: "Index the log by cursor",
    session: { id: sessionId(1), turn: 6 }
  }),
  decision(11, {
    choice: "Keep second timestamps",
    supersedes: [3],
    session: { id: sessionId(1), turn: 6 }
  }),
  text(12, "report", "Step 4 is done: the read path.", codex, { id: sessionId(1), turn: 7 }),
  check(
    13,
    7,
    [
      { decision: 10, result: "unsupported", reason: "No test or query uses the index." },
      { decision: 11, result: "corroborated", reason: "The diff changes the timestamp unit." }
    ],
    "- The migration also drops the `legacy_status` column; no decision declares it."
  ),
  decision(14, {
    choice: "Retry reads three times",
    author: claude,
    needsReview: true,
    session: { id: sessionId(2), turn: 2 }
  })
]

/** Session 1 is on this machine; session 9 is not. */
export const coreAttachments: ReadonlyArray<Attachment> = [
  { sessionId: sessionId(1), workstreamId: coreWorkstream.id, attachedAt: now - 3_000_000 },
  { sessionId: sessionId(9), workstreamId: coreWorkstream.id, attachedAt: now - 2_000_000 }
]

export { entryId, workstream, workstreamId }
