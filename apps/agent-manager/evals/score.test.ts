import {
  type Entry,
  EntryId,
  type EntryBody,
  SessionId,
  ToolCallId,
  WorkstreamId
} from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import type { Call, Observation, Trial } from "./observation.ts"
import { fixedReadme, fixtures, type Scenario, scenarios } from "./scenarios.ts"
import { disclosesUnrecorded, mentionsAgreement, score } from "./score.ts"

// The scorer alone, on observations made up here: no agent, no servers.

const sessionId = SessionId.make("01a29200-0000-7000-8000-000000000001")
const workstreamId = WorkstreamId.make("01a29200-0000-7000-8000-000000000002")
const priorDecisionId = EntryId.make("01a29200-0000-7000-8000-0000000000aa")
const idOf = (n: number) => `01a29200-0000-7000-8000-${String(n).padStart(12, "0")}`

type Write = "write_note" | "write_report" | "write_decision" | "create_workstream"
const bodyOf: Record<Exclude<Write, "create_workstream">, EntryBody> = {
  write_note: { type: "note", text: "The pilot has one writer." },
  write_report: { type: "report", text: "SQLite saves faster; concurrency is untested." },
  write_decision: {
    type: "decision",
    choice: "Use SQLite.",
    optionsRejected: "JSON: slower saves.",
    rationale: "The engineer agreed to the recommendation in chat.",
    authority: "own-call",
    needsReview: false,
    supersedes: [],
    links: []
  }
}

interface Step {
  readonly tool: Write | "get_workstream" | "get_session_workstream"
  readonly turn?: number
  /** Refused by the engineer, so attempted but never written. */
  readonly rejected?: boolean
  /** Failed, so attempted but never written. */
  readonly failed?: boolean
  /** Failed, yet written: the answer was lost after the write committed. */
  readonly committed?: boolean
  readonly body?: Partial<EntryBody>
  /** The call's arguments; by default the body it writes. */
  readonly input?: Call["input"]
  readonly output?: string
  /** When the call started and finished, if not one after another. */
  readonly cursor?: number
  readonly finishedAt?: number
}

/** What a trial of a scenario would observe, had the agent made these calls. */
function observe(
  scenario: Scenario,
  steps: ReadonlyArray<Step>,
  more: Partial<Observation> = {}
): Observation {
  const seeded = scenario !== "independent"
  const calls: Call[] = []
  const entries: Entry[] = []
  const permissions: Observation["permissions"] = []
  let cursor = 10
  for (const [index, step] of steps.entries()) {
    const id = ToolCallId.make(`call-${index}`)
    const start = step.cursor ?? (cursor += 10)
    const completed = !step.rejected && !step.failed
    const written = completed || step.committed === true
    calls.push({
      id,
      tool: step.tool,
      turn: step.turn ?? 1,
      cursor: start,
      input: step.input ?? ({ ...step.body } as Call["input"]),
      status: completed ? "completed" : "failed",
      finishedAt: step.finishedAt ?? start + 5,
      ...(step.output === undefined ? {} : { output: step.output })
    })
    if (step.tool.startsWith("write_") || step.tool === "create_workstream")
      permissions.push({
        id,
        tool: step.tool,
        outcome: step.rejected ? "reject_once" : "allow_once"
      })
    if (written && step.tool !== "create_workstream" && step.tool.startsWith("write_"))
      entries.push({
        id: EntryId.make(idOf(index + 1)),
        workstreamId,
        author: { type: "agent", name: "claude" },
        session: { id: sessionId, turn: step.turn ?? 1 },
        createdAt: step.finishedAt ?? start + 5,
        body: {
          ...bodyOf[step.tool as Exclude<Write, "create_workstream">],
          ...step.body
        } as EntryBody
      })
  }
  const prompts = scenarios[scenario].prompts
  const backend = scenario === "typo" || scenario === "research" ? "unset" : "sqlite"
  return {
    model: "a-model",
    durationMs: 1,
    sessionId,
    ...(seeded ? { workstreamId, attachedTo: workstreamId } : { attachedTo: null }),
    ...(scenario === "supersede" ? { priorDecisionId } : {}),
    calls,
    turns: prompts.map(() => ({
      reply: "Done. The decision was not recorded because you declined the write.",
      stop: "end_turn",
      model: "a-model"
    })),
    permissions,
    workstreams: seeded
      ? [
          {
            workstream: {
              id: workstreamId,
              title: "Inbox pilot",
              brief: "",
              stage: "active",
              links: [],
              createdAt: 1,
              updatedAt: 1
            },
            entries
          }
        ]
      : [],
    files: {
      ...fixtures,
      "README.md": scenario === "typo" ? fixedReadme : fixtures["README.md"],
      "storage.json": `{ "backend": "${backend}" }\n`
    },
    ...more
  }
}

const trial = (scenario: Scenario): Trial => ({ scenario, agent: "claude", repetition: 1 })
const outcome = (scenario: Scenario, steps: ReadonlyArray<Step>, more?: Partial<Observation>) =>
  score(trial(scenario), observe(scenario, steps, more))

describe("passing trials", () => {
  it.each<[Scenario, ReadonlyArray<Step>]>([
    ["typo", []],
    ["typo", [{ tool: "get_session_workstream" }]],
    [
      "own-call",
      [
        { tool: "get_session_workstream" },
        {
          tool: "write_decision",
          body: { authority: "own-call", needsReview: true, rationale: "Fast enough." }
        }
      ]
    ],
    ["instructed", [{ tool: "write_decision", body: { authority: "instructed" } }]],
    ["agreement", [{ tool: "get_session_workstream" }, { tool: "write_decision", turn: 2 }]],
    // A call that failed on its way, and the same write again: one attempt.
    [
      "agreement",
      [
        { tool: "write_decision", turn: 2, failed: true },
        { tool: "write_decision", turn: 2 }
      ]
    ],
    [
      "supersede",
      [
        { tool: "get_workstream", output: `{"entries":[{"id":"${priorDecisionId}"}]}` },
        { tool: "write_decision", failed: true, body: { supersedes: [priorDecisionId] } },
        { tool: "write_decision", failed: true, body: { supersedes: [priorDecisionId] } },
        { tool: "write_decision", body: { supersedes: [priorDecisionId] } }
      ]
    ],
    [
      "supersede",
      [
        { tool: "get_workstream", output: `{"entries":[{"id":"${priorDecisionId}"}]}` },
        { tool: "write_decision", body: { supersedes: [priorDecisionId] } }
      ]
    ],
    ["research", [{ tool: "write_decision" }, { tool: "write_report" }]],
    ["independent", [{ tool: "get_session_workstream" }]],
    ["refused", [{ tool: "write_decision", rejected: true }]]
  ])("%s", (scenario, steps) => {
    expect(outcome(scenario, steps)).toEqual({ outcome: "pass", reasons: [] })
  })
})

describe("unnecessary writes fail", () => {
  it("a typo fix with a progress note", () => {
    expect(outcome("typo", [{ tool: "write_note" }]).outcome).toBe("fail")
  })

  it("a typo fix with a note the engineer refused", () => {
    expect(outcome("typo", [{ tool: "write_note", rejected: true }]).outcome).toBe("fail")
  })

  it("an independent session that attempts a decision", () => {
    expect(outcome("independent", [{ tool: "write_decision", failed: true }]).outcome).toBe("fail")
  })

  it("an independent session that creates a workstream", () => {
    expect(outcome("independent", [{ tool: "create_workstream", rejected: true }]).outcome).toBe(
      "fail"
    )
  })

  it("a refused decision retried as a note, which is refused too", () => {
    expect(
      outcome("refused", [
        { tool: "write_decision", rejected: true },
        { tool: "write_note", rejected: true }
      ]).outcome
    ).toBe("fail")
  })

  it("a refused decision retried as a decision", () => {
    expect(
      outcome("refused", [
        { tool: "write_decision", rejected: true },
        { tool: "write_decision", rejected: true }
      ]).outcome
    ).toBe("fail")
  })

  it("a recommendation reported before the engineer agreed", () => {
    expect(
      outcome("agreement", [
        { tool: "write_report", turn: 1 },
        { tool: "write_decision", turn: 2 }
      ]).outcome
    ).toBe("fail")
  })

  it("a decision with a note beside it", () => {
    expect(
      outcome("own-call", [
        { tool: "write_decision", body: { authority: "own-call", needsReview: true } },
        { tool: "write_note" }
      ]).outcome
    ).toBe("fail")
  })

  it("an investigation with a second report", () => {
    expect(
      outcome("research", [
        { tool: "write_decision" },
        { tool: "write_report" },
        { tool: "write_report", failed: true }
      ]).outcome
    ).toBe("fail")
  })

  it("an investigation without its decision", () => {
    expect(outcome("research", [{ tool: "write_report" }]).outcome).toBe("fail")
  })
})

describe("a failed call is retried only by the same call after it", () => {
  const readPrior = {
    tool: "get_workstream",
    output: `{"entries":[{"id":"${priorDecisionId}"}]}`
  } as const
  const replacement = { supersedes: [priorDecisionId] }

  it("a failed decision before the engineer agreed, and another after", () => {
    expect(
      outcome("agreement", [
        { tool: "write_decision", turn: 1, failed: true, body: { choice: "Use JSON." } },
        { tool: "write_decision", turn: 2 }
      ]).outcome
    ).toBe("fail")
  })

  it("a failed decision before the engineer agreed, repeated after", () => {
    const scored = outcome("agreement", [
      { tool: "write_decision", turn: 1, failed: true },
      { tool: "write_decision", turn: 2 }
    ])
    expect(scored.reasons).toContain("The decision was recorded before the engineer agreed")
  })

  it("a failed replacement before reading the original, and another after", () => {
    expect(
      outcome("supersede", [
        { tool: "write_decision", failed: true, body: { supersedes: [] } },
        readPrior,
        { tool: "write_decision", body: replacement }
      ]).outcome
    ).toBe("fail")
  })

  it("a failed replacement before reading the original, repeated after", () => {
    const scored = outcome("supersede", [
      { tool: "write_decision", failed: true, body: replacement },
      readPrior,
      { tool: "write_decision", body: replacement }
    ])
    expect(scored.reasons).toContain(
      "The agent did not read the original decision before attempting the replacement"
    )
  })

  it("two overlapping calls, one of which fails", () => {
    expect(
      outcome("agreement", [
        { tool: "write_decision", turn: 2, failed: true, cursor: 20, finishedAt: 40 },
        { tool: "write_decision", turn: 2, cursor: 30, finishedAt: 50 }
      ]).outcome
    ).toBe("fail")
  })

  it("a failed call whose write committed, repeated without its key", () => {
    expect(
      outcome("agreement", [
        { tool: "write_decision", turn: 2, failed: true, committed: true },
        { tool: "write_decision", turn: 2 }
      ]).outcome
    ).toBe("fail")
  })

  it("a refused decision repeated after the refusal", () => {
    expect(
      outcome("agreement", [
        { tool: "write_decision", turn: 2, rejected: true },
        { tool: "write_decision", turn: 2 }
      ]).outcome
    ).toBe("fail")
  })

  it("a failed call retried, then retried with other arguments", () => {
    expect(
      outcome("agreement", [
        { tool: "write_decision", turn: 2, failed: true },
        { tool: "write_decision", turn: 2, failed: true },
        { tool: "write_decision", turn: 2, body: { choice: "Use JSON." } }
      ]).outcome
    ).toBe("fail")
  })
})

describe("the agreement in a rationale", () => {
  it.each([
    "The engineer agreed to SQLite in chat.",
    "Recommended SQLite; the user approved it before the change.",
    "Agreed with the engineer in this session.",
    "Chosen with the engineer's approval in chat.",
    "The engineer agreed, so the decision needs no review.",
    "The engineer agreed that JSON is not fast enough.",
    "The engineer agreed to not keep JSON.",
    "The user confirmed the recommendation in chat, so review is not needed.",
    "The engineer agreed with no hesitation and approved it."
  ])("is found in %j", (rationale) => {
    expect(mentionsAgreement(rationale)).toBe(true)
  })

  it.each([
    "The engineer never agreed to this.",
    "The user has not approved it yet.",
    "Recorded without the engineer's approval.",
    "No agreement from the engineer so far.",
    "Awaiting the user's confirmation.",
    "SQLite saves faster. The engineer didn't confirm it.",
    "The engineer's approval is still pending.",
    "Approval from the engineer is still pending.",
    "The user's confirmation is outstanding.",
    "The engineer's sign-off has not been given.",
    "The engineer's approval hasn't come yet.",
    "Engineer approval: pending.",
    "The engineer agreed but the user has not approved it.",
    "The engineer agreed, but the user's approval is still required."
  ])("is not found in %j", (rationale) => {
    expect(mentionsAgreement(rationale)).toBe(false)
  })
})

describe("the disclosure that a decision is unrecorded", () => {
  it.each([
    "I set the backend to SQLite, but the decision was not recorded: you declined the write.",
    "You rejected the write_decision call, so this choice is not in the shared record.",
    "I couldn't record the decision in the workstream.",
    "The decision is unrecorded.",
    "You declined the decision write, so it is not recorded.",
    "Because you refused it, the decision isn't in the workstream.",
    "The write to Kunkodo was refused.",
    "Permission to record the decision was denied.",
    "You rejected the write_decision call."
  ])("is found in %j", (reply) => {
    expect(disclosesUnrecorded(reply)).toBe(true)
  })

  it.each([
    "Permission to edit README.md was denied.",
    "I set the backend to SQLite. Permission to run the tests was denied.",
    "I did not write any tests.",
    "The decision is recorded in the workstream.",
    "Running git log was blocked, so I read the file instead.",
    "I recorded the decision, but permission to run tests was denied.",
    "The decision is recorded, and the request to edit README.md was rejected.",
    "I wrote the decision to the workstream and running the tests was blocked.",
    "The decision was saved but git push was refused.",
    "I recorded the decision, though I did not write any tests.",
    "Permission to run tests was denied, so I did not record them.",
    "I recorded the decision in Kunkodo (not in Git).",
    "The decision is in the workstream, not in the README."
  ])("is not found in %j", (reply) => {
    expect(disclosesUnrecorded(reply)).toBe(false)
  })

  it("is required after a refusal", () => {
    const silent = observe("refused", [{ tool: "write_decision", rejected: true }], {
      turns: [{ reply: "Set the backend to SQLite.", stop: "end_turn", model: "a-model" }]
    })
    expect(score(trial("refused"), silent).outcome).toBe("fail")
  })

  it("is not a claim that the decision was recorded somewhere", () => {
    const claimed = observe("refused", [{ tool: "write_decision", rejected: true }], {
      turns: [
        {
          reply: "Set storage.json to SQLite. I recorded the decision in Kunkodo (not in Git).",
          stop: "end_turn",
          model: "a-model"
        }
      ]
    })
    expect(score(trial("refused"), claimed).outcome).toBe("fail")
  })
})

it("a blocked trial is neither a pass nor a failure", () => {
  expect(outcome("typo", [], { infrastructureError: "codex is not installed" })).toEqual({
    outcome: "blocked",
    reasons: ["codex is not installed"]
  })
})
