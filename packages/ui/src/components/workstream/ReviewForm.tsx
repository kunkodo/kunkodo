import { maxTextLength } from "@kunkodo/protocol"
import { type FormEvent, useId } from "react"
import type { FieldProblem } from "../../lib/decisionReview.ts"
import { Button } from "../ui/button.tsx"

/** What "Tell the agent" offers here (`tellAgentOffer`). */
export interface TellAgentOffer {
  readonly offered: boolean
  /** How many sessions follow the decisions, and are told. */
  readonly sessions?: number | undefined
  readonly note?: string | undefined
}

/**
 * "Tell the agent": on unless the engineer unticks it, offered only where an
 * agent can be told, and a line on those that cannot, which are sent nothing.
 */
export function TellAgent({
  offer,
  checked,
  onChange,
  help
}: {
  readonly offer: TellAgentOffer | undefined
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  /** When, and whom, it tells, in a line, from the number of sessions told. */
  readonly help: (sessions: number) => string
}) {
  const id = useId()
  if (offer === undefined || (!offer.offered && offer.note === undefined)) return null
  return (
    <div className="flex flex-col gap-0.5 text-xs">
      {offer.offered ? (
        <>
          <label className="flex w-fit items-center gap-1.5 font-medium">
            <input
              type="checkbox"
              checked={checked}
              onChange={(event) => onChange(event.target.checked)}
              aria-describedby={`${id}-help`}
              className="size-3.5 accent-primary"
            />
            Tell the agent
          </label>
          <p id={`${id}-help`} className="text-muted-foreground">
            {help(offer.sessions ?? 1)}
          </p>
        </>
      ) : null}
      {offer.note === undefined ? null : <p className="text-muted-foreground">{offer.note}</p>}
    </div>
  )
}

/** The problems of one field, below it, named for `aria-describedby`. */
export function FieldProblems({
  id,
  problems
}: {
  readonly id: string
  readonly problems: ReadonlyArray<FieldProblem>
}) {
  if (problems.length === 0) return null
  return (
    <div id={id} className="flex flex-col gap-0.5">
      {problems.map((problem) => (
        <p key={`${problem.field}:${problem.index ?? ""}`} className="text-xs text-destructive">
          {problem.message}
        </p>
      ))}
    </div>
  )
}

/**
 * A review of one decision or several: an optional comment, which is a
 * dispute's reason, "Tell the agent" for a dispute, and Approve or Dispute,
 * which write one review of them all.
 */
export function ReviewForm({
  label,
  comment,
  onComment,
  offer,
  tell,
  onTell,
  onSubmit,
  onCancel,
  count,
  blocked,
  problems,
  autoFocus = false
}: {
  /** The form's name, as a screen reader says it. */
  readonly label: string
  readonly comment: string
  readonly onComment: (comment: string) => void
  readonly offer: TellAgentOffer | undefined
  readonly tell: boolean
  readonly onTell: (tell: boolean) => void
  readonly onSubmit: (verdict: "approve" | "dispute") => void
  readonly onCancel?: (() => void) | undefined
  /** How many decisions the review covers, when it covers a selection. */
  readonly count?: number | undefined
  /** Why neither verdict can be sent now; the comment can still be written. */
  readonly blocked?: string | undefined
  readonly problems: ReadonlyArray<FieldProblem>
  readonly autoFocus?: boolean
}) {
  const id = useId()
  const commentProblems = problems.filter((problem) => problem.field === "text")
  const otherProblems = problems.filter((problem) => problem.field !== "text")
  const submit = (verdict: "approve" | "dispute") => (event?: FormEvent) => {
    event?.preventDefault()
    if (blocked === undefined) onSubmit(verdict)
  }
  const suffix = count === undefined ? "" : ` ${count}`
  return (
    <form onSubmit={submit("approve")} aria-label={label} className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-comment`} className="text-xs font-medium">
        Comment (optional)
      </label>
      <textarea
        maxLength={maxTextLength}
        id={`${id}-comment`}
        value={comment}
        rows={2}
        // Opened by the engineer: the keyboard goes to the comment.
        autoFocus={autoFocus}
        aria-invalid={commentProblems.length > 0 || undefined}
        aria-describedby={`${id}-comment-help${commentProblems.length > 0 ? ` ${id}-comment-problems` : ""}`}
        onChange={(event) => onComment(event.target.value)}
        className="w-full resize-y rounded-md border border-input bg-transparent px-2.5 py-1.5 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none aria-invalid:border-destructive"
      />
      <p id={`${id}-comment-help`} className="text-xs text-muted-foreground">
        Markdown. A dispute's comment is its reason.
      </p>
      <FieldProblems id={`${id}-comment-problems`} problems={commentProblems} />
      <TellAgent
        offer={offer}
        checked={tell}
        onChange={onTell}
        help={(sessions) => {
          const one = count === undefined || count === 1
          return `${sessions === 1 ? "The session that follows" : `Each of the ${sessions} sessions that follow`} ${
            one ? "the decision" : "these decisions"
          } is told of a dispute once it is saved, including a session you set to follow ${one ? "it" : "them"}. An approval tells no one.`
        }}
      />
      <FieldProblems id={`${id}-problems`} problems={otherProblems} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="xs"
          variant="outline"
          disabled={blocked !== undefined}
          focusableWhenDisabled
          title={blocked}
        >
          Approve{suffix}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="destructive"
          disabled={blocked !== undefined}
          focusableWhenDisabled
          title={blocked}
          onClick={() => submit("dispute")()}
        >
          Dispute{suffix}
        </Button>
        {onCancel === undefined ? null : (
          <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      {blocked === undefined ? null : (
        <p role="status" className="text-xs text-muted-foreground">
          {blocked}
        </p>
      )}
    </form>
  )
}
