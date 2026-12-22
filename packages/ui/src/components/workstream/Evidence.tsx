import type { DecisionEvidence } from "@kunkodo/client"
import type { SessionId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { FileDiff } from "lucide-react"
import { useId } from "react"
import { evidenceSummary, fileChangeLabel, hunkRange, testResultLabel } from "../../lib/evidence.ts"
import { Badge } from "./DecisionParts.tsx"

/** Where "Open in session" goes: the session on this machine, at its turn's first row. */
export interface EvidenceTurnTarget {
  readonly sessionId: SessionId
  readonly turn: number
  readonly fromCursor: number
}

/** The hash of a session's page that opens it at a cursor of its log. */
export const transcriptCursorHash = (cursor: number) => `cursor-${cursor}`

/** The cursor a session page's hash opens it at, if it names one. */
export const transcriptCursorOf = (hash: string): number | undefined => {
  const found = /^cursor-(\d+)$/.exec(hash)
  return found === null ? undefined : Number(found[1])
}

const resultStyle = (result: string) =>
  result === "passed"
    ? "border-emerald-600/40 text-emerald-800 dark:text-emerald-400"
    : result === "failed"
      ? "border-destructive/50 text-destructive"
      : "border-border text-muted-foreground"

const linkClass = "underline underline-offset-2 hover:text-foreground"

function Files({ files }: { readonly files: DecisionEvidence["files"] }) {
  if (files.length === 0) return null
  return (
    <div className="flex flex-col gap-0.5">
      <h5 className="font-medium text-muted-foreground">Files</h5>
      <ul aria-label="Files changed" className="flex flex-col gap-1">
        {files.map((file) => (
          <li key={file.path} className="flex flex-col">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <code className="font-mono wrap-anywhere">
                {file.previousPath === undefined
                  ? file.path
                  : `${file.previousPath} → ${file.path}`}
              </code>
              <span className="text-muted-foreground">{fileChangeLabel(file.status)}</span>
              {file.binary === true ? (
                <span className="text-muted-foreground">binary</span>
              ) : (
                <span>
                  <span className="text-emerald-800 dark:text-emerald-400">+{file.added}</span>{" "}
                  <span className="text-destructive">−{file.removed}</span>
                  <span className="sr-only">
                    {` (${file.added} lines added, ${file.removed} removed)`}
                  </span>
                </span>
              )}
            </span>
            {file.hunks.length === 0 ? null : (
              <span className="text-muted-foreground">
                Lines {file.hunks.map((hunk) => hunkRange(hunk)).join(", ")}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * What the turn that wrote a decision did, as the Agent Manager saw it
 * (evidence-pointers-jira 0002): its commits, the files it changed with the
 * lines added and removed and each hunk as a line range, and the tests it
 * ran, passed, failed or unknown. No diff is shown (0001). Whether some of it
 * was left out to fit, and whether the decision's own turn was captured
 * before it was written, so that this is a later turn's, are said apart from
 * the lists, which fold away. "Open in session" goes to the turn only where
 * this machine has its session.
 */
export function EvidenceDetails({
  evidence,
  target,
  showLate = true
}: {
  readonly evidence: DecisionEvidence
  /** The turn's session on this machine, if it is here. */
  readonly target: EvidenceTurnTarget | undefined
  /** Whether to say that a decision's evidence is a later turn's. */
  readonly showLate?: boolean
}) {
  const id = useId()
  const { commits, tests, cut, late, turn } = evidence
  return (
    // A group, not a landmark: a turn's evidence shows on each of its decisions.
    <div
      role="group"
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-1 rounded-md border px-2.5 py-1.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <FileDiff aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <h4 id={`${id}-heading`} className="font-medium">
          What turn {turn.turn} did
        </h4>
        {target === undefined ? null : (
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: target.sessionId }}
            hash={transcriptCursorHash(target.fromCursor)}
            className={`${linkClass} ml-auto`}
          >
            Open in session at turn {target.turn}
          </Link>
        )}
      </div>
      {showLate && late ? (
        <p className="text-muted-foreground">
          Written after its own turn was captured: this is what turn {turn.turn}, the next turn its
          session ended, did.
        </p>
      ) : null}
      {cut ? (
        // Cut to fit, or Git's objects missing at capture (0009): the cause is left open.
        <p className="text-amber-800 dark:text-amber-400">
          Part of this turn's record is missing: what is here is what was recorded.
        </p>
      ) : null}
      <details className="group">
        <summary className="w-fit cursor-pointer text-muted-foreground">
          {evidenceSummary(evidence)}
        </summary>
        <div className="mt-1.5 flex flex-col gap-2">
          {commits.length === 0 ? null : (
            <div className="flex flex-col gap-0.5">
              <h5 className="font-medium text-muted-foreground">Commits</h5>
              <ul aria-label="Commits" className="flex flex-col gap-0.5">
                {commits.map((commit) => (
                  <li key={commit.sha} className="flex gap-2">
                    <code className="shrink-0 font-mono" title={commit.sha}>
                      {commit.sha.slice(0, 7)}
                    </code>
                    <span className="min-w-0 wrap-anywhere">{commit.subject}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Files files={evidence.files} />
          {tests.length === 0 ? null : (
            <div className="flex flex-col gap-0.5">
              <h5 className="font-medium text-muted-foreground">Test runs</h5>
              <ul aria-label="Test runs" className="flex flex-col gap-1">
                {tests.map((test) => (
                  <li key={test.toolCallId} className="flex flex-wrap items-center gap-x-2">
                    <Badge className={resultStyle(test.result)}>
                      {testResultLabel(test.result)}
                    </Badge>
                    <code className="min-w-0 font-mono wrap-anywhere">{test.command}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>
    </div>
  )
}
