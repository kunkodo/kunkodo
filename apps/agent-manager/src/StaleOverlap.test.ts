import { describe, expect, it } from "vitest"
import { type Entry, EntryId, ProjectId, SessionId, WorkstreamId } from "@kunkodo/protocol"
import {
  changedPathsOf,
  decisionsOfBoundary,
  judgeTouches,
  longestUnjudged,
  maxNoticeDecisions,
  type StaleTouch,
  staleNoticeText
} from "./StaleOverlap.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const project = ProjectId.make("01a28d6d-51b4-7691-9683-0000000000dd")
const session = SessionId.make("01a28d6d-51b4-7691-9683-0000000000a1")
const other = SessionId.make("01a28d6d-51b4-7691-9683-0000000000a2")
const checker = SessionId.make("01a28d6d-51b4-7691-9683-0000000000a3")

let sequence = 0
const nextId = () => EntryId.make(`01a28d6d-51b4-7691-9683-${String(++sequence).padStart(12, "0")}`)

const entry = (body: Entry["body"], from?: { id: SessionId; turn: number }): Entry => ({
  id: nextId(),
  workstreamId,
  author: from === undefined ? { type: "person", name: "Ada" } : { type: "agent", name: "Claude" },
  ...(from === undefined ? {} : { session: from }),
  createdAt: sequence,
  body
})

const decision = (choice: string, from: { id: SessionId; turn: number } = { id: other, turn: 1 }) =>
  entry(
    {
      type: "decision",
      choice,
      optionsRejected: "",
      rationale: "",
      authority: "own-call",
      needsReview: false,
      supersedes: [],
      links: []
    },
    from
  )

const review = (target: Entry, verdict: "approve" | "dispute") =>
  entry({ type: "review", targets: [target.id], verdict, text: "" })

const approved = (choice: string, from?: { id: SessionId; turn: number }) => {
  const made = decision(choice, from)
  return [made, review(made, "approve")] as const
}

const evidence = (
  turn: { id: SessionId; turn: number },
  decisions: ReadonlyArray<Entry>,
  lateDecisions: ReadonlyArray<Entry> = []
) =>
  entry(
    {
      type: "evidence",
      turn,
      decisions: decisions.map((listed) => listed.id),
      lateDecisions: lateDecisions.map((listed) => listed.id),
      project,
      commits: [],
      files: [],
      diff: "",
      cut: false,
      tests: [],
      span: { fromCursor: 1, toCursor: 2 }
    },
    turn
  )

const check = (verdicts: ReadonlyArray<Entry>) =>
  entry(
    {
      type: "check",
      checkedTurn: { id: session, turn: 9 },
      results: [],
      stale: verdicts.map(({ id }) => ({ decisionId: id, verdict: "holds", reason: "Holds." })),
      undeclared: ""
    },
    { id: checker, turn: 1 }
  )

const touch = (overrides: Partial<StaleTouch> = {}): StaleTouch => ({
  turn: 5,
  workstreamId,
  sourceSessionId: other,
  sourceTurn: 1,
  late: false,
  files: ["a.ts"],
  ...overrides
})

const ids = (touched: ReturnType<typeof judgeTouches>) =>
  touched.map(({ decision: found, turns, files }) => ({ id: found.id, turns, files }))

describe("changedPathsOf", () => {
  it("reads both paths of a rename or a copy, and one of anything else", () => {
    const output = ["M", "a.ts", "R087", "old.ts", "new.ts", "C100", "x.ts", "y.ts", "D", "gone.ts"]
    expect(changedPathsOf(`${output.join("\0")}\0`, 0)).toEqual({
      paths: new Set(["a.ts", "old.ts", "new.ts", "x.ts", "y.ts", "gone.ts"]),
      cut: false
    })
  })

  it("keeps the paths read before output that was cut short", () => {
    expect(changedPathsOf("M\0a.ts\0R100\0old.ts\0", 12)).toEqual({
      paths: new Set(["a.ts"]),
      cut: true
    })
    expect(changedPathsOf("", 0)).toEqual({ paths: new Set(), cut: false })
  })

  it("keeps paths with spaces, tabs and newlines as they are", () => {
    expect(changedPathsOf("A\0a b\tc\nd.ts\0", 0).paths).toEqual(new Set(["a b\tc\nd.ts"]))
  })
})

describe("decisionsOfBoundary", () => {
  it("takes what the boundary's evidence lists, once it is written", () => {
    const own = decision("Own", { id: other, turn: 2 })
    const late = decision("Late", { id: other, turn: 1 })
    const entries = [own, late, evidence({ id: other, turn: 2 }, [own], [late])]
    expect(decisionsOfBoundary(entries, other, 2, true)).toEqual([own.id, late.id])
  })

  it("before that, the turn's decisions, and a late boundary's uncovered ones before it", () => {
    const earlier = decision("Earlier", { id: other, turn: 1 })
    const covered = decision("Covered", { id: other, turn: 2 })
    const late = decision("Late", { id: other, turn: 2 })
    const own = decision("Own", { id: other, turn: 3 })
    const elsewhere = decision("Another session's", { id: session, turn: 3 })
    const entries = [
      earlier,
      covered,
      late,
      own,
      elsewhere,
      evidence({ id: other, turn: 2 }, [covered])
    ]
    expect(decisionsOfBoundary(entries, other, 3, false)).toEqual([own.id])
    expect(decisionsOfBoundary(entries, other, 3, true)).toEqual([late.id, own.id])
  })
})

describe("judgeTouches", () => {
  it("names each approved decision once, with every turn and file that touched it", () => {
    const [first, firstApproval] = approved("Use SQLite")
    const [second, secondApproval] = approved("Keep one index")
    const entries = [first, second, firstApproval, secondApproval]
    const touches = [
      touch({ turn: 3, files: ["b.ts"] }),
      touch({ turn: 5, files: ["a.ts", "b.ts"] })
    ]
    expect(ids(judgeTouches(entries, session, touches))).toEqual([
      { id: first.id, turns: [3, 5], files: ["a.ts", "b.ts"] },
      { id: second.id, turns: [3, 5], files: ["a.ts", "b.ts"] }
    ])
  })

  it("takes a decision whose evidence is not written yet", () => {
    const [made, approval] = approved("Not evidenced yet", { id: other, turn: 4 })
    const [found] = judgeTouches([made, approval], session, [touch({ sourceTurn: 4 })])
    expect(found?.decision.id).toBe(made.id)
    expect(found?.evidence).toBeUndefined()
  })

  it("takes only approved decisions: not declared, disputed, superseded or stale ones", () => {
    const declared = decision("Declared")
    const disputed = decision("Disputed")
    const superseded = decision("Superseded")
    const stale = decision("Stale")
    const replacing = entry(
      {
        type: "decision",
        choice: "Replaces it",
        optionsRejected: "",
        rationale: "",
        authority: "own-call",
        needsReview: false,
        supersedes: [superseded.id],
        links: []
      },
      { id: other, turn: 2 }
    )
    const upended = entry(
      {
        type: "check",
        checkedTurn: { id: other, turn: 3 },
        results: [],
        stale: [{ decisionId: stale.id, verdict: "upended", reason: "Gone" }],
        undeclared: ""
      },
      { id: checker, turn: 1 }
    )
    const entries = [
      declared,
      disputed,
      superseded,
      stale,
      review(disputed, "dispute"),
      review(superseded, "approve"),
      review(stale, "approve"),
      replacing,
      upended
    ]
    expect(judgeTouches(entries, session, [touch()])).toEqual([])
  })

  it("leaves out the session's own decisions of the touching turn or later", () => {
    const [earlier, earlierApproval] = approved("Earlier", { id: session, turn: 4 })
    const [same, sameApproval] = approved("Same turn", { id: session, turn: 5 })
    const entries = [earlier, same, earlierApproval, sameApproval]
    const touches = [
      touch({ sourceSessionId: session, sourceTurn: 4 }),
      touch({ sourceSessionId: session, sourceTurn: 5 })
    ]
    expect(ids(judgeTouches(entries, session, touches)).map(({ id }) => id)).toEqual([earlier.id])
  })
})

describe("longestUnjudged", () => {
  it("puts the decisions never judged first, then those judged longest ago", () => {
    const [a, b, c, d] = ["A", "B", "C", "D"].map((choice) => ({ decision: decision(choice) }))
    const entries = [check([a!.decision, b!.decision]), check([a!.decision])]
    expect(longestUnjudged(entries, [a!, b!, c!, d!]).map(({ decision: x }) => x)).toEqual([
      c!.decision,
      d!.decision,
      b!.decision,
      a!.decision
    ])
  })
})

const touched = (choices: ReadonlyArray<string>, files: ReadonlyArray<string> = ["a.ts"]) =>
  choices.map((choice) => ({
    workstreamId,
    decision: decision(choice),
    evidence: undefined,
    turns: [2, 3],
    files
  }))

describe("the notice", () => {
  it("names each decision once, escaped, with its turns and files", () => {
    const [first] = touched(["Choice <b>&</b>"], ['a".ts', "b.ts"])
    const text = staleNoticeText([first!])
    expect(text).toContain("supersede it")
    expect(text).toContain(
      `<kunkodo-touched-decision id="${first!.decision.id}" workstream="${workstreamId}" turns="2, 3" files="a&quot;.ts, b.ts">`
    )
    expect(text).toContain("Choice &lt;b&gt;&amp;&lt;/b&gt;")
    expect(staleNoticeText([])).toBeUndefined()
  })

  it("counts decisions and files past its bounds, and cuts a long choice", () => {
    const many = Array.from({ length: 12 }, (_, index) => `f${index}.ts`)
    const all = touched(
      Array.from({ length: maxNoticeDecisions + 2 }, (_, index) => `Choice ${index}`),
      many
    )
    const text = staleNoticeText(all) ?? ""
    expect(text).toContain("f9.ts and 2 more")
    expect(text.match(/<kunkodo-touched-decision /g)).toHaveLength(maxNoticeDecisions)
    expect(text).toContain("2 more approved decisions were touched too")
    expect(staleNoticeText(touched(["x".repeat(400)]))).toContain(`${"x".repeat(300)}…`)
  })

  it("counts a decision touched by several turns once against its bound", () => {
    const [made, approval] = approved("Once")
    const touches = Array.from({ length: maxNoticeDecisions + 5 }, (_, index) =>
      touch({ turn: index + 1 })
    )
    const text = staleNoticeText(judgeTouches([made, approval], session, touches)) ?? ""
    expect(text.match(/<kunkodo-touched-decision /g)).toHaveLength(1)
    expect(text).not.toContain("more approved decisions")
  })
})
