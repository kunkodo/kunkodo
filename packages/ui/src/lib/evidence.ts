import type { DecisionEvidence } from "@kunkodo/client"
import type { EvidenceHunk } from "@kunkodo/protocol"

// How the app says what a turn that wrote decisions did (evidence-pointers-jira
// 0002, 0007): its commits, the files it changed with their hunks as line
// ranges, and the tests it ran. A value a later version adds is said by its
// name, never as one this version knows.

/** How git changed a file, in words; one a later version adds by its name. */
export const fileChangeLabel = (status: string): string => {
  switch (status) {
    case "added":
      return "Added"
    case "modified":
      return "Modified"
    case "deleted":
      return "Deleted"
    case "renamed":
      return "Renamed"
    case "copied":
      return "Copied"
    case "type_changed":
      return "Type changed"
    default:
      return `Change: ${status}`
  }
}

/** A test run's outcome in words; one a later version adds by its name. */
export const testResultLabel = (result: string): string => {
  switch (result) {
    case "passed":
      return "Passed"
    case "failed":
      return "Failed"
    case "unknown":
      return "Result unknown"
    default:
      return `Result: ${result}`
  }
}

const range = (start: number, lines: number) =>
  lines === 1 ? `${start}` : `${start}–${start + lines - 1}`

/**
 * A hunk as the lines it covers after the turn, and before it where those
 * differ: `12–18`, `12–18 (was 10–14)`; lines only removed say where they were.
 */
export const hunkRange = ({ oldStart, oldLines, newStart, newLines }: EvidenceHunk): string => {
  if (newLines === 0) return `removed ${range(oldStart, oldLines)}`
  if (oldLines === 0) return `added ${range(newStart, newLines)}`
  const after = range(newStart, newLines)
  const before = range(oldStart, oldLines)
  return after === before ? after : `${after} (was ${before})`
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * The evidence in a line, for its summary: how many commits, files with the
 * lines added and removed, and test runs, with the failed ones. Evidence that
 * was cut (evidence-pointers-jira 0007, 0009) is partial, for whatever reason:
 * it says only what was recorded, never that nothing changed.
 */
export const evidenceSummary = ({ commits, files, tests, cut }: DecisionEvidence): string => {
  const added = files.reduce((sum, file) => sum + file.added, 0)
  const removed = files.reduce((sum, file) => sum + file.removed, 0)
  const failed = tests.filter(({ result }) => result === "failed").length
  const commitsPart = count(commits.length, "commit", "commits")
  const filesPart = `${count(files.length, "file", "files")} (+${added} −${removed})`
  const testsPart = `${count(tests.length, "test run", "test runs")}${failed === 0 ? "" : `, ${failed} failed`}`
  if (cut) {
    const recorded = [
      commits.length === 0 ? undefined : commitsPart,
      files.length === 0 ? undefined : filesPart,
      tests.length === 0 ? undefined : testsPart
    ].filter((part) => part !== undefined)
    return recorded.length === 0 ? "Nothing recorded" : `Recorded: ${recorded.join(" · ")}`
  }
  return [
    commitsPart,
    files.length === 0 ? "no file changed" : filesPart,
    tests.length === 0 ? "no test run" : testsPart
  ].join(" · ")
}
