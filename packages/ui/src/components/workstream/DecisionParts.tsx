import type { CheckBody, DecisionState, Entry, EntryId, SessionId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { cn } from "cn"
import type { ReactNode } from "react"
import {
  checkResultLabel,
  decisionName,
  reasonText,
  staleVerdictLabel
} from "../../lib/decisionReview.ts"
import { statusLabel } from "../../lib/workstreams.ts"
import { Markdown } from "../session/Markdown.tsx"

/** How a place points at an entry: in the log, or from another page to the log. */
export type EntryRefRender = (id: EntryId, children: ReactNode) => ReactNode

/** How a place names a session: by its title where the page knows it, as a link to it. */
export type SessionRefRender = (id: SessionId) => ReactNode

const someSession: SessionRefRender = () => "a session"

export function Badge({
  className,
  children
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <span className={cn("rounded-sm border px-1.5 py-px text-xs font-medium", className)}>
      {children}
    </span>
  )
}

const statusStyle: Record<DecisionState["status"], string> = {
  declared: "border-border text-muted-foreground",
  approved: "border-emerald-600/40 text-emerald-800 dark:text-emerald-400",
  disputed: "border-destructive/50 text-destructive",
  superseded: "border-border text-muted-foreground",
  stale: "border-amber-500/50 text-amber-800 dark:text-amber-400"
}

/** A decision's derived status (wcc 0011). */
export function StatusBadge({ status }: { readonly status: DecisionState["status"] }) {
  return <Badge className={statusStyle[status]}>{statusLabel[status]}</Badge>
}

export const needsReviewStyle = "border-amber-500/50 text-amber-800 dark:text-amber-400"

/**
 * Why a decision waits for the engineer, one line per open reason (0010):
 * the agent's own flag, a check that could not corroborate it, with the
 * check's words, an agent superseding a decision the engineer approved, or a
 * later turn that upended it, by its session and turn, with the checker's
 * words (evidence-pointers-jira 0003).
 */
export function ReviewReasons({
  decisionId,
  state,
  find,
  entryRef,
  sessionRef = someSession
}: {
  readonly decisionId: EntryId
  readonly state: DecisionState
  readonly find: (id: EntryId) => Entry | undefined
  readonly entryRef: EntryRefRender
  readonly sessionRef?: SessionRefRender
}) {
  if (state.reviewReasons.length === 0) return null
  return (
    <ul aria-label="Why it needs review" className="flex flex-col gap-0.5 text-xs">
      {state.reviewReasons.map((reason, index) => {
        const { text, source, detail, upendedBy } = reasonText(reason, decisionId, find)
        return (
          <li key={index} className="text-amber-800 dark:text-amber-400">
            {upendedBy === undefined ? (
              text
            ) : (
              <>
                The checker found that turn {upendedBy.turn} of {sessionRef(upendedBy.id)} upended
                it.
              </>
            )}
            {source === undefined ? null : (
              <>
                {" "}
                {entryRef(
                  source.id,
                  reason.type === "check" || reason.type === "stale" ? "See the check" : source.name
                )}
              </>
            )}
            {detail === undefined ? null : (
              <span className="block text-muted-foreground">“{detail}”</span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

const verdictStyle = (verdict: string) =>
  verdict === "holds"
    ? "border-emerald-600/40 text-emerald-800 dark:text-emerald-400"
    : verdict === "upended"
      ? needsReviewStyle
      : "border-border text-muted-foreground"

const resultStyle = (result: string) =>
  result === "corroborated"
    ? "border-emerald-600/40 text-emerald-800 dark:text-emerald-400"
    : result === "unsupported"
      ? needsReviewStyle
      : "border-border text-muted-foreground"

/**
 * A checker's review of an agent's turn (0008): its result for each decision it was
 * given, with its reason and a way to the decision; its verdict on each approved
 * decision whose files the turn changed, upended or still holding
 * (evidence-pointers-jira 0003); and what it found that no decision declares.
 */
export function CheckResults({
  body,
  find,
  entryRef,
  showSubject = true
}: {
  /** Whether to show the checked turn. */
  readonly showSubject?: boolean
  readonly body: CheckBody
  readonly find: (id: EntryId) => Entry | undefined
  readonly entryRef: EntryRefRender
}) {
  return (
    <div className="flex flex-col gap-2">
      {showSubject ? (
        <p className="text-xs text-muted-foreground">
          Checked turn {body.checkedTurn.turn} of{" "}
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: body.checkedTurn.id }}
            className="underline underline-offset-2"
          >
            the agent session
          </Link>
          .
        </p>
      ) : null}
      {body.results.length === 0 ? (
        (body.stale?.length ?? 0) > 0 ? null : (
          <p className="text-sm text-muted-foreground">No decisions to check.</p>
        )
      ) : (
        <ul aria-label="Results" className="flex flex-col gap-1.5">
          {body.results.map(({ decisionId, result, reason }) => (
            <li key={decisionId} className="flex flex-col gap-0.5 text-sm">
              <span className="flex flex-wrap items-center gap-1.5">
                <Badge className={resultStyle(result)}>{checkResultLabel(result)}</Badge>
                {entryRef(decisionId, decisionName(find(decisionId)))}
              </span>
              <span className="text-xs text-muted-foreground">{reason}</span>
            </li>
          ))}
        </ul>
      )}
      {body.stale === undefined || body.stale.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          <h4 className="text-xs font-medium text-muted-foreground">
            Approved decisions whose files the turn changed
          </h4>
          <ul aria-label="Verdicts on approved decisions" className="flex flex-col gap-1.5">
            {body.stale.map(({ decisionId, verdict, reason }) => (
              <li key={decisionId} className="flex flex-col gap-0.5 text-sm">
                <span className="flex flex-wrap items-center gap-1.5">
                  <Badge className={verdictStyle(verdict)}>{staleVerdictLabel(verdict)}</Badge>
                  {entryRef(decisionId, decisionName(find(decisionId)))}
                </span>
                <span className="text-xs text-muted-foreground">{reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {body.undeclared.trim() === "" ? null : (
        <div className="flex flex-col gap-0.5">
          <h4 className="text-xs font-medium text-muted-foreground">Not declared as decisions</h4>
          <Markdown text={body.undeclared} />
        </div>
      )}
    </div>
  )
}
