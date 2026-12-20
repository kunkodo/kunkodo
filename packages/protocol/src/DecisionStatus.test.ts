import { assert, describe, it } from "@effect/vitest"
import { type DecisionState, deriveDecisionStates } from "./DecisionStatus.ts"
import { type Entry, EntryId, type EntryBody, SessionId, WorkstreamId } from "./index.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const id = (n: number) => EntryId.make(`01a27717-87aa-7000-8000-${String(n).padStart(12, "0")}`)

const sessionId = SessionId.make("01a27717-87aa-7000-8000-000000000001")

const agent = { type: "agent", name: "claude" } as const
const person = { type: "person", name: "James" } as const

let next = 0
const entry = (author: Entry["author"], body: EntryBody): Entry => ({
  id: id(++next),
  workstreamId,
  author,
  createdAt: next,
  body
})

const decision = (
  author: Entry["author"],
  options: { readonly supersedes?: ReadonlyArray<EntryId>; readonly needsReview?: boolean } = {}
) =>
  entry(author, {
    type: "decision",
    choice: "c",
    optionsRejected: "",
    rationale: "r",
    authority: "own-call",
    needsReview: options.needsReview ?? false,
    supersedes: options.supersedes ?? [],
    links: []
  })

const review = (author: Entry["author"], verdict: string, ...targets: Array<Entry>) =>
  entry(author, {
    type: "review",
    verdict,
    targets: [targets[0]!.id, ...targets.slice(1).map((t) => t.id)],
    text: ""
  })

const check = (target: Entry, result = "unsupported", author: Entry["author"] = agent) =>
  entry(author, {
    type: "check",
    checkedTurn: { id: sessionId, turn: 1 },
    results: [{ decisionId: target.id, result, reason: "Checked the diff." }],
    undeclared: ""
  })

const state = (overrides: Partial<DecisionState>): DecisionState => ({
  status: "declared",
  supersededBy: [],
  reviewedBy: [],
  needsReview: false,
  reviewReasons: [],
  ...overrides
})

const agentFlag = { type: "agent_flag" } as const

describe("deriveDecisionStates", () => {
  it("flags an agent's decision written in a turn that held an unvouched event", () => {
    const stamped = (author: Entry["author"]): Entry => ({
      ...decision(author),
      session: { id: sessionId, turn: 2, unvouchedEvent: true }
    })
    const byAgent = stamped(agent)
    const unstamped = decision(agent)
    const byPerson = stamped(person)
    const approve = review(person, "approve", byAgent)
    const states = deriveDecisionStates([byAgent, unstamped, byPerson])
    assert.deepStrictEqual(
      states.get(byAgent.id),
      state({ needsReview: true, reviewReasons: [{ type: "unvouched_event" }] })
    )
    assert.deepStrictEqual(states.get(unstamped.id), state({}))
    assert.deepStrictEqual(states.get(byPerson.id), state({ status: "approved" }))
    // A person's review clears it, as any reason.
    assert.deepStrictEqual(
      deriveDecisionStates([byAgent, approve]).get(byAgent.id),
      state({ status: "approved", reviewedBy: [approve.id] })
    )
  })

  it("declares an agent's decision and approves a person's", () => {
    const byAgent = decision(agent, { needsReview: true })
    const byPerson = decision(person, { needsReview: true })
    const states = deriveDecisionStates([byAgent, byPerson])
    assert.deepStrictEqual(
      states.get(byAgent.id),
      state({ needsReview: true, reviewReasons: [agentFlag] })
    )
    assert.deepStrictEqual(states.get(byPerson.id), state({ status: "approved" }))
  })

  it("lets the latest review by a person decide, and clears needs review", () => {
    const d = decision(agent, { needsReview: true })
    const dispute = review(person, "dispute", d)
    const approve = review(person, "approve", d)
    assert.deepStrictEqual(
      deriveDecisionStates([d, dispute]).get(d.id),
      state({ status: "disputed", reviewedBy: [dispute.id] })
    )
    assert.deepStrictEqual(
      deriveDecisionStates([d, dispute, approve]).get(d.id),
      state({ status: "approved", reviewedBy: [dispute.id, approve.id] })
    )
  })

  it("counts no review by an agent, and keeps the status for an unknown verdict", () => {
    const d = decision(agent, { needsReview: true })
    const byAgent = review(agent, "approve", d)
    assert.deepStrictEqual(
      deriveDecisionStates([d, byAgent]).get(d.id),
      state({ needsReview: true, reviewReasons: [agentFlag] })
    )
    const approve = review(person, "approve", d)
    const later = review(person, "abstain", d)
    assert.deepStrictEqual(
      deriveDecisionStates([d, approve, later]).get(d.id),
      state({ status: "approved", reviewedBy: [approve.id, later.id] })
    )
  })

  it("supersedes for good, and keeps needs review open until a person acts", () => {
    const d = decision(agent, { needsReview: true })
    const approve = review(person, "approve", d)
    const byAgent = decision(agent, { supersedes: [d.id] })
    const late = review(person, "approve", d)
    const states = deriveDecisionStates([d, byAgent, late])
    assert.deepStrictEqual(
      states.get(d.id),
      state({ status: "superseded", supersededBy: [byAgent.id], reviewedBy: [late.id] })
    )
    assert.deepStrictEqual(
      deriveDecisionStates([d, approve, byAgent]).get(d.id)?.status,
      "superseded"
    )
    assert.deepStrictEqual(
      deriveDecisionStates([d, byAgent]).get(d.id),
      state({
        status: "superseded",
        supersededBy: [byAgent.id],
        needsReview: true,
        reviewReasons: [agentFlag]
      })
    )
    const byPerson = decision(person, { supersedes: [d.id] })
    const both = deriveDecisionStates([d, byAgent, byPerson])
    assert.deepStrictEqual(
      both.get(d.id),
      state({ status: "superseded", supersededBy: [byAgent.id, byPerson.id] })
    )
    assert.deepStrictEqual(both.get(byPerson.id), state({ status: "approved" }))
  })

  it("raises review again when a check follows a review, and clears it on a later review", () => {
    const d = decision(agent, { needsReview: true })
    const approve = review(person, "approve", d)
    const unsupported = check(d)
    const dispute = review(person, "dispute", d)
    assert.deepStrictEqual(
      deriveDecisionStates([d, approve, unsupported]).get(d.id),
      state({
        status: "approved",
        reviewedBy: [approve.id],
        needsReview: true,
        reviewReasons: [{ type: "check", checkId: unsupported.id }]
      })
    )
    assert.deepStrictEqual(
      deriveDecisionStates([d, approve, unsupported, dispute]).get(d.id),
      state({ status: "disputed", reviewedBy: [approve.id, dispute.id] })
    )
  })

  it("keeps each unsupported reason until a person supersedes or reviews the decision", () => {
    const d = decision(agent, { needsReview: true })
    const first = check(d)
    const second = check(d)
    const byAgent = decision(agent, { supersedes: [d.id] })
    const byPerson = decision(person, { supersedes: [d.id] })
    const entries = [d, first, byAgent, check(d, "corroborated"), second]
    assert.deepStrictEqual(
      deriveDecisionStates(entries).get(d.id),
      state({
        status: "superseded",
        supersededBy: [byAgent.id],
        needsReview: true,
        reviewReasons: [
          agentFlag,
          { type: "check", checkId: first.id },
          { type: "check", checkId: second.id }
        ]
      })
    )
    assert.deepStrictEqual(
      deriveDecisionStates([...entries, byPerson]).get(d.id),
      state({ status: "superseded", supersededBy: [byAgent.id, byPerson.id] })
    )
    const abstain = review(person, "abstain", d)
    assert.deepStrictEqual(
      deriveDecisionStates([...entries, abstain]).get(d.id),
      state({ status: "superseded", supersededBy: [byAgent.id], reviewedBy: [abstain.id] })
    )
  })

  it("opens review for an agent's replacement only for targets approved at the time", () => {
    const approved = decision(person)
    const declared = decision(agent)
    const disputed = decision(agent)
    const dispute = review(person, "dispute", disputed)
    const replacement = decision(agent, { supersedes: [approved.id, declared.id, disputed.id] })
    assert.deepStrictEqual(
      deriveDecisionStates([approved, declared, disputed, dispute, replacement]).get(
        replacement.id
      ),
      state({
        needsReview: true,
        reviewReasons: [{ type: "agent_supersede", decisionId: approved.id }]
      })
    )
    const replacesUnapproved = decision(agent, { supersedes: [declared.id, disputed.id] })
    assert.deepStrictEqual(
      deriveDecisionStates([declared, disputed, dispute, replacesUnapproved]).get(
        replacesUnapproved.id
      ),
      state({})
    )
    const approval = review(person, "approve", declared)
    assert.deepStrictEqual(
      deriveDecisionStates([declared, disputed, dispute, replacesUnapproved, approval]).get(
        replacesUnapproved.id
      ),
      state({})
    )
    const replaceDeclared = decision(agent, { supersedes: [declared.id], needsReview: true })
    const entries = [declared, approval, replaceDeclared]
    assert.deepStrictEqual(
      deriveDecisionStates(entries).get(replaceDeclared.id),
      state({
        needsReview: true,
        reviewReasons: [agentFlag, { type: "agent_supersede", decisionId: declared.id }]
      })
    )
    const approveReplacement = review(person, "approve", replaceDeclared)
    assert.deepStrictEqual(
      deriveDecisionStates([...entries, approveReplacement]).get(replaceDeclared.id),
      state({ status: "approved", reviewedBy: [approveReplacement.id] })
    )
  })

  it("opens review for a check result this build does not know", () => {
    const d = decision(agent)
    const inconclusive = check(d, "inconclusive")
    assert.deepStrictEqual(
      deriveDecisionStates([d, inconclusive]).get(d.id),
      state({ needsReview: true, reviewReasons: [{ type: "check", checkId: inconclusive.id }] })
    )
  })

  it("opens no review when a person replaces an approved decision", () => {
    const approved = decision(person)
    const replacement = decision(person, { supersedes: [approved.id] })
    assert.deepStrictEqual(
      deriveDecisionStates([approved, replacement]).get(replacement.id),
      state({ status: "approved" })
    )
  })

  it("treats an author type this build does not know as not a person", () => {
    const approved = decision(person)
    const later: Entry["author"] = { type: "service", name: "x" }
    const replacement = decision(later, { supersedes: [approved.id] })
    assert.deepStrictEqual(
      deriveDecisionStates([approved, replacement]).get(replacement.id),
      state({
        needsReview: true,
        reviewReasons: [{ type: "agent_supersede", decisionId: approved.id }]
      })
    )
  })

  it("skips references to anything but an earlier decision, and unknown kinds", () => {
    const note = entry(person, { type: "note", text: "n" })
    const d = decision(agent)
    const later = decision(agent)
    const unknown = entry(agent, { type: "unknown", raw: { type: "finding" } })
    const states = deriveDecisionStates([
      note,
      d,
      review(person, "dispute", note, later),
      decision(agent, { supersedes: [note.id] }),
      check(note),
      check(later),
      check(d, "corroborated"),
      check(d, "unsupported", person),
      later,
      unknown
    ])
    assert.isFalse(states.has(note.id))
    assert.isFalse(states.has(unknown.id))
    assert.deepStrictEqual(states.get(d.id), state({}))
    assert.deepStrictEqual(states.get(later.id), state({}))
  })
})
