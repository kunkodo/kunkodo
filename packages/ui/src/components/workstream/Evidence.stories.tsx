import { expect, within } from "storybook/test"
import preview from "../../../.storybook/preview.ts"
import { decisionEvidence } from "../../test/evidenceFixtures.ts"
import { sessionId } from "../../test/fixtures.ts"
import { noSnapshot } from "../../test/storyTest.ts"
import { loadRouter, withRouter } from "../../test/withRouter.tsx"
import { EvidenceDetails } from "./Evidence.tsx"

const meta = preview.meta({
  component: EvidenceDetails,
  loaders: [loadRouter],
  decorators: [withRouter],
  args: {
    evidence: decisionEvidence(),
    target: { sessionId: sessionId(1), turn: 3, fromCursor: 40 }
  }
})

/** Opens the folded lists, as the engineer does, to show what the turn did. */
const unfold = async (
  canvas: { findByText: (text: RegExp) => Promise<HTMLElement> },
  userEvent: { click: (element: Element) => Promise<void> }
) => userEvent.click(await canvas.findByText(/^2 commits · 4 files/))

/**
 * What the turn that wrote a decision did, on this machine: its commits, its
 * files with lines added and removed and each hunk's lines, a renamed file
 * and a binary one, and its test runs passed, failed and unknown; and a way
 * to the turn in its session.
 */
export const Unfolded = meta.story({
  async play({ canvas, userEvent }) {
    await unfold(canvas, userEvent)
    await canvas.findByRole("list", { name: "Test runs" })
  }
})

Unfolded.test(
  "lists the commits, files with hunks as line ranges, and each test's result",
  noSnapshot,
  async ({ canvas }) => {
    const files = within(canvas.getByRole("list", { name: "Files changed" }))
    await expect(files.getByText("Lines 1–42 (was 1–20), 110–167 (was 88–93)")).toBeVisible()
    await expect(files.getByText("Lines added 1–140")).toBeVisible()
    await expect(
      files.getByText(
        "apps/workstream-coordinator/src/Db.ts → apps/workstream-coordinator/src/Store.ts"
      )
    ).toBeVisible()
    await expect(files.getByText("binary")).toBeVisible()
    const commits = within(canvas.getByRole("list", { name: "Commits" }))
    await expect(commits.getByText("4a1a352")).toBeVisible()
    const tests = within(canvas.getByRole("list", { name: "Test runs" }))
    await expect(tests.getByText("Passed")).toBeVisible()
    await expect(tests.getByText("Failed")).toBeVisible()
    await expect(tests.getByText("Result unknown")).toBeVisible()
  }
)

/** Folded, as the log shows it at first: a line that sums it, and the way to the turn. */
export const Folded = meta.story({
  async play({ canvas }) {
    await canvas.findByRole("link", { name: "Open in session at turn 3" })
  }
})

Folded.test("opens the session at the turn's first cursor", noSnapshot, async ({ canvas }) => {
  await expect(
    canvas.getByText("2 commits · 4 files (+230 −16) · 3 test runs, 1 failed")
  ).toBeVisible()
  await expect(canvas.getByRole("link", { name: "Open in session at turn 3" })).toHaveAttribute(
    "href",
    `/sessions/${sessionId(1)}#cursor-40`
  )
  await expect(canvas.queryByRole("list", { name: "Files changed" })).not.toBeVisible()
})

/** Its session is not on this machine: no way to the turn, which only that machine has. */
export const SessionElsewhere = meta.story({
  args: { target: undefined },
  async play({ canvas }) {
    await canvas.findByRole("heading", { name: "What turn 3 did" })
    await expect(canvas.queryByRole("link")).toBeNull()
  }
})

/** Part of the turn's record is missing: it says so, and sums only what was recorded. */
export const Cut = meta.story({
  args: { evidence: decisionEvidence({ cut: true }) },
  async play({ canvas }) {
    await canvas.findByText(/Part of this turn's record is missing/)
    await canvas.findByText(/^Recorded: 2 commits · 4 files/)
  }
})

/**
 * Nothing of the turn's changes recorded, as when Git's objects were gone at
 * capture: it never says that nothing changed.
 */
export const CutWithNothingRecorded = meta.story({
  args: { evidence: decisionEvidence({ cut: true, commits: [], files: [], tests: [] }) },
  async play({ canvas }) {
    await canvas.findByText("Nothing recorded")
    await expect(canvas.queryByText(/no file changed/)).toBeNull()
  }
})

/**
 * A decision written after its own turn was captured: its evidence is the
 * next turn's, which says so.
 */
export const Late = meta.story({
  args: {
    evidence: decisionEvidence({ late: true, turn: { id: sessionId(1), turn: 4 } }),
    target: { sessionId: sessionId(1), turn: 4, fromCursor: 97 }
  },
  async play({ canvas }) {
    await canvas.findByText(/Written after its own turn was captured/)
  }
})

/** A turn that committed nothing, changed no file and ran no test: its line says so. */
export const NothingDone = meta.story({
  args: { evidence: decisionEvidence({ commits: [], files: [], tests: [] }) },
  async play({ canvas }) {
    await canvas.findByText("0 commits · no file changed · no test run")
  }
})
