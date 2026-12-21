import { describe, expect, it } from "vitest"
import {
  type Entry,
  EntryId,
  type EvidenceEntryInput,
  ProjectId,
  SessionId,
  WorkstreamId
} from "@kunkodo/protocol"
import {
  changedPathsOf,
  maxNoticeDecisions,
  noticeOf,
  staleNoticeText,
  touchedDecisions
} from "./StaleOverlap.ts"

const workstreamId = WorkstreamId.make("01a28d6d-51b4-7691-9683-0000000000cc")
const project = ProjectId.make("01a28d6d-51b4-7691-9683-0000000000dd")
const otherProject = ProjectId.make("01a28d6d-51b4-7691-9683-0000000000de")
const session = SessionId.make("01a28d6d-51b4-7691-9683-0000000000a1")
const other = SessionId.make("01a28d6d-51b4-7691-9683-0000000000a2")

let sequence = 0
const id = () => EntryId.make(`01a28d6d-51b4-7691-9683-${String(++sequence).padStart(12, "0")}`)

const entry = (body: Entry["body"], from?: { id: SessionId; turn: number }): Entry => ({
  id: id(),
  workstreamId,
  author: from === undefined ? { type: "person", name: "Ada" } : { type: "agent", name: "Claude" },
  ...(from === undefined ? {} : { session: from }),
  createdAt: sequence,
  body
})

const decision = (choice: string, from: { id: SessionId; turn: number }) =>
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

const evidence = (
  decisions: ReadonlyArray<Entry>,
  files: EvidenceEntryInput["files"],
  options: { lateDecisions?: ReadonlyArray<Entry>; projectId?: ProjectId } = {}
) =>
  entry(
    {
      type: "evidence",
      turn: { id: other, turn: 1 },
      decisions: decisions.map((listed) => listed.id),
      lateDecisions: (options.lateDecisions ?? []).map((listed) => listed.id),
      project: options.projectId ?? project,
      commits: [],
      files,
      diff: "",
      cut: false,
      tests: [],
      span: { fromCursor: 1, toCursor: 2 }
    },
    { id: other, turn: 1 }
  )

const file = (path: string, previousPath?: string) => ({
  path,
  ...(previousPath === undefined ? {} : { previousPath }),
  status: previousPath === undefined ? ("modified" as const) : ("renamed" as const),
  added: 1,
  removed: 0,
  hunks: []
})

const touched = (entries: ReadonlyArray<Entry>, changed: ReadonlyArray<string>, turn = 5) =>
  touchedDecisions({
    entries,
    sessionId: session,
    turn,
    projectId: project,
    changed: new Set(changed)
  }).map(({ decisionId, files }) => ({ decisionId, files }))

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

describe("touchedDecisions", () => {
  it("finds approved decisions whose evidence names a changed file, in log order", () => {
    const first = decision("Use SQLite", { id: other, turn: 1 })
    const second = decision("Keep one index", { id: other, turn: 1 })
    const untouched = decision("Name it Kunkodo", { id: other, turn: 1 })
    const entries = [
      first,
      second,
      untouched,
      evidence([first, second], [file("db.ts"), file("index.ts")]),
      evidence([untouched], [file("name.ts")]),
      review(first, "approve"),
      review(second, "approve"),
      review(untouched, "approve")
    ]
    expect(touched(entries, ["index.ts", "db.ts", "readme.md"])).toEqual([
      { decisionId: first.id, files: ["db.ts", "index.ts"] },
      { decisionId: second.id, files: ["db.ts", "index.ts"] }
    ])
    expect(touched(entries, ["readme.md"])).toEqual([])
  })

  it("takes only approved decisions: not declared, disputed, superseded or stale ones", () => {
    const declared = decision("Declared", { id: other, turn: 1 })
    const disputed = decision("Disputed", { id: other, turn: 1 })
    const superseded = decision("Superseded", { id: other, turn: 1 })
    const stale = decision("Stale", { id: other, turn: 1 })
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
    const check = entry(
      {
        type: "check",
        checkedTurn: { id: other, turn: 3 },
        results: [],
        stale: [{ decisionId: stale.id, verdict: "upended", reason: "Gone" }],
        undeclared: ""
      },
      { id: SessionId.make("01a28d6d-51b4-7691-9683-0000000000a3"), turn: 1 }
    )
    const entries = [
      declared,
      disputed,
      superseded,
      stale,
      evidence([declared, disputed, superseded, stale], [file("a.ts")]),
      review(disputed, "dispute"),
      review(superseded, "approve"),
      review(stale, "approve"),
      replacing,
      check
    ]
    expect(touched(entries, ["a.ts"])).toEqual([])
  })

  it("leaves out evidence of another project", () => {
    const elsewhere = decision("Elsewhere", { id: other, turn: 1 })
    const entries = [
      elsewhere,
      evidence([elsewhere], [file("a.ts")], { projectId: otherProject }),
      review(elsewhere, "approve")
    ]
    expect(touched(entries, ["a.ts"])).toEqual([])
  })

  it("leaves out the session's own decisions of the turn or later, and keeps earlier ones", () => {
    const earlier = decision("Earlier", { id: session, turn: 4 })
    const same = decision("Same turn", { id: session, turn: 5 })
    const entries = [
      earlier,
      same,
      evidence([earlier, same], [file("a.ts")]),
      review(earlier, "approve"),
      review(same, "approve")
    ]
    expect(touched(entries, ["a.ts"])).toEqual([{ decisionId: earlier.id, files: ["a.ts"] }])
  })

  it("counts a late decision's evidence, and a rename by either path", () => {
    const late = decision("Late", { id: other, turn: 1 })
    const entries = [
      late,
      evidence([], [file("new.ts", "old.ts")], { lateDecisions: [late] }),
      review(late, "approve")
    ]
    expect(touched(entries, ["old.ts"])).toEqual([{ decisionId: late.id, files: ["old.ts"] }])
    expect(touched(entries, ["new.ts"])).toEqual([{ decisionId: late.id, files: ["new.ts"] }])
  })

  it("leaves out a decision with no evidence, such as a person's own", () => {
    const own = entry({
      type: "decision",
      choice: "A person's",
      optionsRejected: "",
      rationale: "",
      authority: "own-call",
      needsReview: false,
      supersedes: [],
      links: []
    })
    expect(touched([own], ["a.ts"])).toEqual([])
  })
})

const judged = (from: ReadonlyArray<Entry>, files: ReadonlyArray<string>) =>
  from.map((found) => ({ decision: found, files }))

describe("the notice", () => {
  const decisions = Array.from({ length: maxNoticeDecisions + 2 }, (_, index) =>
    decision(`Choice ${index} <b>&</b>`, { id: other, turn: 1 })
  )

  it("names each decision once, escaped, with its turn and files", () => {
    const [first] = decisions
    const text = staleNoticeText([noticeOf(workstreamId, 3, judged([first!], ['a".ts', "b.ts"]))])
    expect(text).toContain("supersede it")
    expect(text).toContain(
      `<kunkodo-touched-decision id="${first!.id}" workstream="${workstreamId}" turn="3" files="a&quot;.ts, b.ts">`
    )
    expect(text).toContain("Choice 0 &lt;b&gt;&amp;&lt;/b&gt;")
  })

  it("counts files and decisions past its bounds, and says nothing when there is none", () => {
    const many = Array.from({ length: 12 }, (_, index) => `f${index}.ts`)
    const notice = noticeOf(workstreamId, 2, judged(decisions, many))
    expect(notice.decisions[0]?.files).toHaveLength(10)
    expect(notice.decisions[0]?.moreFiles).toBe(2)
    const text = staleNoticeText([notice]) ?? ""
    expect(text).toContain("f9.ts and 2 more")
    expect(text.match(/<kunkodo-touched-decision /g)).toHaveLength(maxNoticeDecisions)
    expect(text).toContain("2 more approved decisions were touched too")
    expect(staleNoticeText([])).toBeUndefined()
    expect(staleNoticeText([{ workstreamId, turn: 1, decisions: [] }])).toBeUndefined()
  })

  it("cuts a long choice", () => {
    const long = decision("x".repeat(400), { id: other, turn: 1 })
    const [cut] = noticeOf(workstreamId, 1, judged([long], ["a.ts"])).decisions
    expect(cut?.choice).toBe(`${"x".repeat(300)}…`)
  })
})
