import { assert, describe, it } from "@effect/vitest"
import { type DecisionState, deriveDecisionStates } from "./DecisionStatus.ts"
import { type Entry, EntryId, type EntryBody, WorkstreamId } from "./index.ts"

const workstreamId = WorkstreamId.make("01a27717-87aa-71ce-9bc3-15f47b72d671")
const id = (n: number) => EntryId.make(`01a27717-87aa-7000-8000-${String(n).padStart(12, "0")}`)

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

const state = (overrides: Partial<DecisionState>): DecisionState => ({
  status: "declared",
  supersededBy: [],
  reviewedBy: [],
  needsReview: false,
  ...overrides
})

describe("deriveDecisionStates", () => {
  it("declares an agent's decision and approves a person's", () => {
    const byAgent = decision(agent, { needsReview: true })
    const byPerson = decision(person, { needsReview: true })
    const states = deriveDecisionStates([byAgent, byPerson])
    assert.deepStrictEqual(states.get(byAgent.id), state({ needsReview: true }))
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
      state({ needsReview: true })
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
      state({ status: "superseded", supersededBy: [byAgent.id], needsReview: true })
    )
    const byPerson = decision(person, { supersedes: [d.id] })
    const both = deriveDecisionStates([d, byAgent, byPerson])
    assert.deepStrictEqual(
      both.get(d.id),
      state({ status: "superseded", supersededBy: [byAgent.id, byPerson.id] })
    )
    assert.deepStrictEqual(both.get(byPerson.id), state({ status: "approved" }))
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
      later,
      unknown
    ])
    assert.isFalse(states.has(note.id))
    assert.isFalse(states.has(unknown.id))
    assert.deepStrictEqual(states.get(d.id), state({}))
    assert.deepStrictEqual(states.get(later.id), state({}))
  })
})
