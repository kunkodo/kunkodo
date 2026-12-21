// Entries and waits for the tests of stale (evidence-pointers-jira 0003).
// Only the tests import this.
import {
  type Entry,
  EntryId,
  type ProjectId,
  SessionId,
  type Workstream,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { CheckerStore } from "../CheckerStore.ts"

/** The session that wrote the approved decisions: another than the one under test. */
export const earlierSession = SessionId.make("01a28d6d-51b4-7691-9683-00000000e001")

let sequence = 0
const nextId = () =>
  EntryId.make(`01a28d6d-51b4-7691-9683-${String(++sequence).padStart(4, "0")}0000e000`)

export const workstreamOf = (id: WorkstreamId): Workstream => ({
  id,
  title: "Stale",
  brief: "",
  stage: "active",
  links: [],
  createdAt: 1,
  updatedAt: 1
})

/**
 * A decision of `writer` (by default a session of no test's), its evidence
 * naming `files` in `projectId`, and a person's approval: an approved
 * decision a later turn can touch.
 */
export const approvedDecision = (
  workstreamId: WorkstreamId,
  projectId: ProjectId,
  choice: string,
  files: ReadonlyArray<string>,
  writer: { readonly id: SessionId; readonly turn: number } = { id: earlierSession, turn: 1 }
) => {
  const decision: Entry = {
    id: nextId(),
    workstreamId,
    author: { type: "agent", name: "Claude" },
    session: writer,
    createdAt: sequence,
    body: {
      type: "decision",
      choice,
      optionsRejected: "",
      rationale: "Because",
      authority: "own-call",
      needsReview: false,
      supersedes: [],
      links: []
    }
  }
  const evidence: Entry = {
    id: nextId(),
    workstreamId,
    author: { type: "agent", name: "Claude" },
    session: writer,
    createdAt: sequence,
    body: {
      type: "evidence",
      turn: writer,
      decisions: [decision.id],
      lateDecisions: [],
      project: projectId,
      commits: [],
      files: files.map((path) => ({ path, status: "modified", added: 2, removed: 1, hunks: [] })),
      diff: files.map((path) => `diff --git a/${path} b/${path}\n+chosen\n`).join(""),
      cut: false,
      tests: [],
      span: { fromCursor: 1, toCursor: 2 }
    }
  }
  return { decision, evidence, approval: reviewOf(workstreamId, decision, "approve") }
}

/** A person's review of a decision. */
export const reviewOf = (
  workstreamId: WorkstreamId,
  decision: Entry,
  verdict: "approve" | "dispute"
): Entry => ({
  id: nextId(),
  workstreamId,
  author: { type: "person", name: "Ada" },
  createdAt: sequence,
  body: { type: "review", targets: [decision.id], verdict, text: "" }
})

/**
 * A boundary of `sessionId` that evidenced decisions in `workstreamId`, as
 * the Agent Manager keeps it: a decision write in `turn`, then the turn's
 * end, whose turn changed `changed`; and, unless `delivered` is false, its
 * evidence written, as the evidence worker would.
 */
export const decisionBoundary = (
  sessionId: SessionId,
  workstreamId: WorkstreamId,
  changed: ReadonlyArray<string>,
  options: { readonly turn?: number; readonly delivered?: boolean } = {}
) =>
  Effect.gen(function* () {
    const store = yield* CheckerStore
    const { turn = 1, delivered = true } = options
    yield* store.recordDecisionWrite({ sessionId, turn, workstreamId })
    yield* store.recordTurn(
      sessionId,
      turn,
      { tree: `tree ${sessionId} ${turn}`, head: "", logCursor: turn },
      false,
      new Set(changed)
    )
    if (delivered) yield* store.clearEvidence({ sessionId, turn, workstreamId })
  })
