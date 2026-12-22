import type { DecisionEvidence } from "@kunkodo/client"
import { describe, expect, it } from "vitest"
import { evidenceSummary, fileChangeLabel, hunkRange, testResultLabel } from "./evidence.ts"
import { pointerActionPhrase, pointerActionTitle } from "./pointers.ts"

const evidence = (fields: Partial<DecisionEvidence>): DecisionEvidence =>
  ({ commits: [], files: [], tests: [], cut: false, ...fields }) as DecisionEvidence

describe("evidence", () => {
  it("says a hunk as the lines it covers, and where they were", () => {
    expect(hunkRange({ oldStart: 10, oldLines: 5, newStart: 12, newLines: 7 })).toBe(
      "12–18 (was 10–14)"
    )
    expect(hunkRange({ oldStart: 4, oldLines: 2, newStart: 4, newLines: 2 })).toBe("4–5")
    expect(hunkRange({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 30 })).toBe("added 1–30")
    expect(hunkRange({ oldStart: 7, oldLines: 1, newStart: 6, newLines: 0 })).toBe("removed 7")
  })

  it("says changes and results this version does not know by their names", () => {
    expect(fileChangeLabel("type_changed")).toBe("Type changed")
    expect(fileChangeLabel("vanished")).toBe("Change: vanished")
    expect(testResultLabel("unknown")).toBe("Result unknown")
    expect(testResultLabel("flaky")).toBe("Result: flaky")
    expect(pointerActionTitle("reviewed")).toBe("Outside action: reviewed")
    expect(pointerActionPhrase("commented")).toBe("commented on")
  })

  it("sums the evidence in a line", () => {
    expect(evidenceSummary(evidence({}))).toBe("0 commits · no file changed · no test run")
    expect(
      evidenceSummary(
        evidence({
          commits: [{ sha: "a".repeat(40), subject: "One" }],
          files: [
            { path: "a.ts", status: "modified", added: 3, removed: 1, hunks: [] },
            { path: "b.ts", status: "added", added: 10, removed: 0, hunks: [] }
          ],
          tests: [
            { command: "pnpm test", result: "failed", toolCallId: "t1" as never },
            { command: "pnpm test", result: "passed", toolCallId: "t2" as never }
          ]
        })
      )
    ).toBe("1 commit · 2 files (+13 −1) · 2 test runs, 1 failed")
  })

  it("says only what cut evidence recorded, never that nothing changed", () => {
    expect(evidenceSummary(evidence({ cut: true }))).toBe("Nothing recorded")
    expect(
      evidenceSummary(evidence({ cut: true, commits: [{ sha: "a".repeat(40), subject: "One" }] }))
    ).toBe("Recorded: 1 commit")
  })
})
