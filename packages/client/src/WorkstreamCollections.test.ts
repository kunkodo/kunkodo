import { assert, it } from "@effect/vitest"
import {
  EntryId,
  EventId,
  forgeItemRefOf,
  ProjectId,
  SessionId,
  WorkstreamId,
  type Entry,
  type EvidenceBody,
  type PointerBody
} from "@kunkodo/protocol"
import { Effect } from "effect"
import { coordinatorLog, fakeCoordinator } from "./test/FakeCoordinator.ts"
import { until } from "./test/FakeManager.ts"
import { sessionId, toolCallId } from "./test/Updates.ts"
import {
  decisionEvents,
  type EventRow,
  evidenceSessionTarget,
  staleEvents
} from "./WorkstreamCollections.ts"

const entryId = (n: number) =>
  EntryId.make(`01960000-1111-7111-8111-${String(n).padStart(12, "0")}`)
const workstreamId = WorkstreamId.make("01960000-1111-7111-8111-111111111101")
const elsewhere = WorkstreamId.make("01960000-1111-7111-8111-111111111102")
const otherSession = SessionId.make("01960000-1111-7111-8111-111111111103")
const project = ProjectId.make("01960000-1111-7111-8111-111111111104")
const agent = { type: "agent", name: "Codex" } as const
const turn = { id: sessionId, turn: 3 }
const entry = (n: number, body: Entry["body"], workstream = workstreamId): Entry => ({
  id: entryId(n),
  body,
  workstreamId: workstream,
  createdAt: n,
  author: agent
})
const decision = {
  type: "decision",
  authority: "own-call",
  choice: "Keep the existing design",
  optionsRejected: "",
  rationale: "It meets the requirements",
  links: [],
  needsReview: false,
  supersedes: []
} as const

it.effect("indexes evidence by the covered decisions and keeps the check's verdict history", () =>
  Effect.gen(function* () {
    const log = coordinatorLog()
    const current = { ...entry(1, decision), session: turn }
    const late = { ...entry(2, decision), session: { ...turn, turn: 2 } }
    const noEvidence = entry(3, decision)
    const evidence: EvidenceBody = {
      type: "evidence",
      turn,
      project,
      decisions: [current.id],
      lateDecisions: [late.id],
      commits: [{ sha: "a".repeat(40), subject: "Implement the choice" }],
      files: [
        {
          path: "new.ts",
          previousPath: "old.ts",
          status: "renamed",
          added: 1,
          removed: 2,
          hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 1 }]
        }
      ],
      diff: "patch",
      cut: true,
      tests: [{ command: "pnpm test", result: "passed", toolCallId }],
      span: { fromCursor: 20, toCursor: 39 }
    }
    const approve = {
      ...entry(4, {
        type: "review",
        targets: [current.id],
        verdict: "approve",
        text: ""
      }),
      author: { type: "person", name: "Engineer" }
    } as const
    const verdictTurn = { id: otherSession, turn: 1 }
    const holds = { decisionId: current.id, verdict: "holds", reason: "Only a refactor" }
    const upended = { decisionId: current.id, verdict: "upended", reason: "Removed the old path" }
    const check = (n: number, verdict: typeof holds) =>
      entry(n, {
        type: "check",
        checkedTurn: verdictTurn,
        results: [],
        undeclared: "",
        stale: [verdict]
      })
    for (const record of [late, current, noEvidence, approve, entry(5, evidence), check(6, holds)])
      log.append({ type: "entry", entry: record })
    const client = yield* fakeCoordinator(log)
    client.start()
    yield* until(() => client.entryState.getSnapshot().status === "live")
    const before = client.history(workstreamId)
    const proof = before.evidenceByDecision.get(current.id)!
    assert.deepStrictEqual(proof, {
      entryId: entryId(5),
      turn,
      commits: evidence.commits,
      files: evidence.files,
      cut: true,
      tests: evidence.tests,
      span: evidence.span,
      late: false
    })
    assert.deepStrictEqual(before.evidenceByDecision.get(late.id), { ...proof, late: true })
    assert.isUndefined(before.evidenceByDecision.get(noEvidence.id))
    assert.isUndefined(evidenceSessionTarget(proof, () => false))
    assert.deepStrictEqual(
      evidenceSessionTarget(proof, (id) => id === sessionId),
      {
        sessionId,
        turn: 3
      }
    )
    assert.strictEqual(before.decisions.get(current.id)?.status, "approved")

    const cursor = log.append({ type: "entry", entry: check(7, upended) })
    yield* until(() => client.entryState.getSnapshot().position?.last.cursor === cursor)
    const after = client.history(workstreamId)
    assert.deepStrictEqual(after.staleVerdictsByDecision.get(current.id), [
      { ...holds, checkId: entryId(6), turn: verdictTurn },
      { ...upended, checkId: entryId(7), turn: verdictTurn }
    ])
    assert.strictEqual(after.decisions.get(current.id)?.status, "stale")
    assert.deepStrictEqual(after.decisions.get(current.id)?.reviewReasons, [
      { type: "stale", checkId: entryId(7) }
    ])
  })
)

it.effect(
  "reads pointers by workstream and session and joins a stored Jira link to later metadata",
  () =>
    Effect.gen(function* () {
      const log = coordinatorLog()
      const host = "issues.example"
      const item = forgeItemRefOf(`https://${host}/browse/APP-9`, new Set([host]))!
      const body: PointerBody = {
        type: "pointer",
        turn,
        toolCallId,
        action: "commented",
        link: {
          kind: item.kind,
          target: `https://${host}/jira/software/projects/APP/boards/1?selectedIssue=APP-9`,
          forge: item.forge
        }
      }
      const first = entry(1, body)
      const second = entry(2, { ...body, turn: { ...turn, turn: 4 } }, elsewhere)
      const other = entry(3, { ...body, turn: { id: otherSession, turn: 1 } })
      for (const record of [first, second, other]) log.append({ type: "entry", entry: record })
      const client = yield* fakeCoordinator(log)
      client.start()
      yield* until(() => client.entryState.getSnapshot().status === "live")
      assert.deepStrictEqual(
        client.history(workstreamId).pointers.map(({ id }) => id),
        [first.id, other.id]
      )
      assert.deepStrictEqual(
        client.pointersForSession(sessionId).map(({ id }) => id),
        [first.id, second.id]
      )
      assert.isUndefined(client.forgeItemForLink(body.link))
      const metadata = {
        item,
        title: "The recorded issue",
        state: "open",
        status: "In Review",
        fetchedAt: 10
      }
      const cursor = log.append({ type: "forge_item", metadata })
      yield* until(() => client.forgeItemState.getSnapshot().position?.last.cursor === cursor)
      assert.deepStrictEqual(client.forgeItemForLink(body.link), { ...metadata, cursor })
      assert.isUndefined(client.forgeItemForLink({ kind: "url", target: item.url }))

      const record = {
        id: EventId.make("01960000-1111-7111-8111-111111111105"),
        subscriber: { type: "session", sessionId },
        createdAt: 11,
        delivery: { type: "pending" },
        event: {
          type: "forge_state_changed",
          workstreamId,
          item,
          state: "open",
          status: "In Progress",
          author: { provider: "jira", login: "Engineer", trust: "engineer" }
        }
      } as const
      const eventCursor = log.append({ type: "event", record })
      yield* until(() => client.eventState.getSnapshot().position?.last.cursor === eventCursor)
      assert.deepStrictEqual(client.eventsForSession(sessionId), [
        { ...record, sessionId, cursor: eventCursor }
      ])
      assert.deepStrictEqual(client.eventsForSession(otherSession), [])
      assert.deepStrictEqual(client.eventsForDecision(first.id), [])
    })
)

it("keeps the latest delivery for each session and all outstanding reviews aside from stale events", () => {
  const decisionId = entryId(1)
  const dispute = {
    type: "decision_disputed",
    workstreamId,
    decisionId,
    author: { type: "person", name: "Engineer" },
    reason: "Review the choice"
  } as const
  const row = (n: number, fields: Partial<EventRow> = {}): EventRow => ({
    id: EventId.make(`01960000-1111-7111-8112-${String(n).padStart(12, "0")}`),
    subscriber: { type: "session", sessionId },
    sessionId,
    event: dispute,
    delivery: { type: "delivered", at: n } as const,
    createdAt: n,
    cursor: n,
    ...fields
  })
  const previous = row(1)
  const waiting = row(2, { delivery: { type: "pending" } })
  const supersede = row(3, {
    event: {
      type: "decision_superseded",
      workstreamId,
      decisionId,
      newDecisionId: entryId(2),
      author: dispute.author,
      choice: "Adopt the replacement"
    }
  })
  const fromChecker = row(4, {
    event: {
      type: "decision_stale",
      workstreamId,
      decisionId,
      checkId: entryId(3),
      author: agent,
      turn,
      reason: "The implementation changed"
    }
  })
  const anotherSession = row(5, {
    subscriber: { type: "session", sessionId: otherSession },
    sessionId: otherSession
  })
  const rows = [fromChecker, anotherSession, waiting, supersede, previous]
  assert.deepEqual(decisionEvents(decisionId, rows), [waiting, supersede, anotherSession])
  assert.deepEqual(staleEvents(decisionId, rows), [fromChecker])
})
