import type { EntryRow } from "@kunkodo/client"
import {
  type DecisionState,
  type Entry,
  type EntryId,
  maxTextLength,
  type SessionSummary
} from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { cn } from "cn"
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { sessionTitle } from "../../lib/sessions.ts"
import { authorityLabel, entryKindLabel, statusLabel } from "../../lib/workstreams.ts"
import { Markdown } from "../session/Markdown.tsx"
import { Button } from "../ui/button.tsx"
import { ActionFeedback } from "./ActionFeedback.tsx"
import { LinkList } from "./LinkList.tsx"
import type { WrittenEntry } from "./NoteComposer.tsx"

/** A review the engineer writes of one decision. */
export interface ReviewInput {
  readonly decisionId: EntryId
  readonly verdict: "approve" | "dispute"
  readonly text: string
  readonly idempotencyKey: string
}

export interface EntryLogProps {
  /** In log order. */
  readonly entries: ReadonlyArray<EntryRow>
  readonly decisions: ReadonlyMap<EntryId, DecisionState>
  /** The Agent Manager's sessions, to name the session an entry was written in. */
  readonly sessions: ReadonlyArray<SessionSummary>
  /**
   * Writes the review; resolves as the workstream client's actions do, with
   * whether the feed confirmed it, and rejects with why it failed.
   */
  readonly onReview: (
    input: ReviewInput
  ) => Promise<WrittenEntry & { readonly confirmation: string }>
  /** Why no review can be written now, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}

const anchor = (id: string) => `entry-${id}`

const when = (timestamp: number) =>
  new Date(timestamp).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

/** Takes the keyboard and the view to another entry of the log (the routes use the hash). */
function EntryRef({ id, children }: { readonly id: string; readonly children: ReactNode }) {
  return (
    <button
      type="button"
      className="text-left underline underline-offset-2 hover:text-foreground"
      onClick={() => {
        const target = document.getElementById(anchor(id))
        target?.scrollIntoView({ block: "center" })
        target?.focus()
      }}
    >
      {children}
    </button>
  )
}

const firstLine = (text: string, limit = 80) => {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

/** How a decision is named where another entry points at it. */
const decisionName = (entries: ReadonlyMap<string, Entry>, id: string) => {
  const body = entries.get(id)?.body
  return body?.type === "decision" ? firstLine(body.choice) : "an earlier decision"
}

const statusStyle: Record<DecisionState["status"], string> = {
  declared: "border-border text-muted-foreground",
  approved: "border-emerald-600/40 text-emerald-800 dark:text-emerald-400",
  disputed: "border-destructive/50 text-destructive",
  superseded: "border-border text-muted-foreground"
}

function Badge({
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

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      {children}
    </div>
  )
}

function ReviewControls({
  decisionId,
  onReview,
  shows,
  unavailable
}: {
  readonly decisionId: EntryId
  readonly onReview: EntryLogProps["onReview"]
  readonly shows: (answer: WrittenEntry) => boolean
  readonly unavailable: string | undefined
}) {
  const id = useId()
  // Kept in the page's memory by decision, so leaving the page keeps it.
  const { state, run, retry } = useWorkstreamAction(`review:${decisionId}`, onReview, { shows })
  const [disputing, setDisputing] = useState(false)
  const disputeButton = useRef<HTMLButtonElement>(null)
  // Back to the button that opened the form, as a dialog returns focus.
  const closeDispute = () => {
    setDisputing(false)
    requestAnimationFrame(() => disputeButton.current?.focus())
  }
  const [reason, setReason] = useState("")
  const sending = state?.status === "sending" ? state.input.verdict : undefined
  const blocked = sending !== undefined || unavailable !== undefined
  const send = (verdict: ReviewInput["verdict"], text: string) => {
    // The same review again after a failure goes under the same key.
    const earlier = state?.input
    const same = earlier !== undefined && earlier.verdict === verdict && earlier.text === text
    void run({
      decisionId,
      verdict,
      text,
      idempotencyKey: same ? earlier.idempotencyKey : crypto.randomUUID()
    })
  }
  const dispute = (event: FormEvent) => {
    event.preventDefault()
    if (blocked) return
    send("dispute", reason.trim())
    closeDispute()
    setReason("")
  }
  return (
    <div className="flex flex-col gap-2">
      {disputing ? (
        <form
          onSubmit={dispute}
          aria-label="Dispute the decision"
          className="flex flex-col gap-1.5"
        >
          <label htmlFor={`${id}-reason`} className="text-xs font-medium">
            Why (optional)
          </label>
          <textarea
            maxLength={maxTextLength}
            id={`${id}-reason`}
            value={reason}
            rows={2}
            // Opened by the engineer: the keyboard goes to the reason.
            autoFocus
            onChange={(event) => setReason(event.target.value)}
            className="w-full resize-y rounded-md border border-input bg-transparent px-2.5 py-1.5 text-sm focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          />
          <div className="flex gap-2">
            <Button
              type="submit"
              size="xs"
              variant="destructive"
              disabled={blocked}
              focusableWhenDisabled
              title={unavailable}
            >
              Dispute
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={closeDispute}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={blocked}
            focusableWhenDisabled
            title={unavailable}
            onClick={() => send("approve", "")}
          >
            {sending === "approve" ? "Approving…" : "Approve"}
          </Button>
          <Button
            ref={disputeButton}
            type="button"
            size="xs"
            variant="outline"
            disabled={blocked}
            focusableWhenDisabled
            title={unavailable}
            onClick={() => setDisputing(true)}
          >
            {sending === "dispute" ? "Disputing…" : "Dispute…"}
          </Button>
        </div>
      )}
      <ActionFeedback
        state={state}
        unavailable={unavailable}
        onRetry={retry === undefined ? undefined : () => void retry()}
        unconfirmed="Review sent. The Workstream Coordinator's feed has not shown it yet."
      />
    </div>
  )
}

function DecisionBody({
  body,
  state,
  byId,
  controls
}: {
  readonly body: Extract<Entry["body"], { type: "decision" }>
  readonly state: DecisionState | undefined
  readonly byId: ReadonlyMap<string, Entry>
  readonly controls: ReactNode
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        state?.status === "superseded" && "text-muted-foreground"
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {state === undefined ? null : (
          <Badge className={statusStyle[state.status]}>{statusLabel[state.status]}</Badge>
        )}
        {state?.needsReview ? (
          <Badge className="border-amber-500/50 text-amber-800 dark:text-amber-400">
            Needs review
          </Badge>
        ) : null}
        <span className="text-xs text-muted-foreground">
          {authorityLabel(body.authority)}
          {body.sourceTrust === undefined ? "" : ` · ${body.sourceTrust}`}
        </span>
      </div>
      {state !== undefined && state.supersededBy.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Superseded by{" "}
          {state.supersededBy.map((id, index) => (
            <span key={id}>
              {index === 0 ? "" : ", "}
              <EntryRef id={id}>{decisionName(byId, id)}</EntryRef>
            </span>
          ))}
        </p>
      ) : null}
      <Markdown text={body.choice} />
      {body.optionsRejected.trim() === "" ? null : (
        <Section title="Options rejected">
          <Markdown text={body.optionsRejected} />
        </Section>
      )}
      <Section title="Rationale">
        <Markdown text={body.rationale} />
      </Section>
      {body.supersedes.length === 0 ? null : (
        <p className="text-xs text-muted-foreground">
          Supersedes{" "}
          {body.supersedes.map((id, index) => (
            <span key={id}>
              {index === 0 ? "" : ", "}
              <EntryRef id={id}>{decisionName(byId, id)}</EntryRef>
            </span>
          ))}
        </p>
      )}
      <LinkList links={body.links} label={`Links of the decision ${firstLine(body.choice, 40)}`} />
      {state === undefined || state.status === "superseded" ? null : controls}
    </div>
  )
}

function EntryBody({
  entry,
  byId
}: {
  readonly entry: Entry
  readonly byId: ReadonlyMap<string, Entry>
}) {
  const { body } = entry
  switch (body.type) {
    case "note":
    case "report":
      return <Markdown text={body.text} />
    case "review":
      return (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">
            Of{" "}
            {body.targets.map((id, index) => (
              <span key={id}>
                {index === 0 ? "" : ", "}
                <EntryRef id={id}>{decisionName(byId, id)}</EntryRef>
              </span>
            ))}
          </p>
          {body.text.trim() === "" ? null : <Markdown text={body.text} />}
        </div>
      )
    default:
      return (
        <p className="text-sm text-muted-foreground">
          An entry of a kind this version of Kunkodo does not show.
        </p>
      )
  }
}

function Written({
  entry,
  sessions
}: {
  readonly entry: Entry
  readonly sessions: ReadonlyArray<SessionSummary>
}) {
  const { author, recordedBy, session } = entry
  const known = session && sessions.find((candidate) => candidate.id === session.id)
  return (
    <p className="flex flex-wrap gap-x-1.5 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">{author.name}</span>
      <span>{author.type === "agent" ? "agent" : author.type === "person" ? "" : author.type}</span>
      {recordedBy === undefined ? null : <span>recorded by {recordedBy.name}</span>}
      <span>·</span>
      <time dateTime={new Date(entry.createdAt).toISOString()}>{when(entry.createdAt)}</time>
      {session === undefined ? null : (
        <>
          <span>·</span>
          <span>
            in{" "}
            {known ? (
              <Link
                to="/sessions/$sessionId"
                params={{ sessionId: session.id }}
                className="underline underline-offset-2 hover:text-foreground"
              >
                {sessionTitle(known)}
              </Link>
            ) : (
              <span title={session.id}>a session not on this machine</span>
            )}
            , turn {session.turn}
          </span>
        </>
      )}
    </p>
  )
}

/**
 * A workstream's log, oldest first: each entry with its kind, author, when,
 * and the session and turn it was written in, a link to that session where
 * the Agent Manager has it. Each decision shows its derived status (decision
 * 0011), what supersedes it, whether it still needs review, and Approve and
 * Dispute, which write a review by the engineer.
 */
export function EntryLog({ entries, decisions, sessions, onReview, unavailable }: EntryLogProps) {
  const byId = new Map<string, Entry>(entries.map((entry) => [entry.id, entry]))
  if (entries.length === 0)
    return <p className="text-sm text-muted-foreground">Nothing in the log yet.</p>
  return (
    <ol aria-label="Log" className="flex flex-col divide-y">
      {entries.map((entry) => {
        const heading = `${anchor(entry.id)}-kind`
        const state = entry.body.type === "decision" ? decisions.get(entry.id) : undefined
        return (
          <li key={entry.id}>
            <article
              id={anchor(entry.id)}
              tabIndex={-1}
              aria-labelledby={heading}
              className="flex flex-col gap-1.5 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <header className="flex flex-col gap-0.5">
                <h3 id={heading} className="text-sm font-medium">
                  {entryKindLabel(entry.body)}
                </h3>
                <Written entry={entry} sessions={sessions} />
              </header>
              {entry.body.type === "decision" ? (
                <DecisionBody
                  body={entry.body}
                  state={state}
                  byId={byId}
                  controls={
                    <ReviewControls
                      decisionId={entry.id}
                      onReview={onReview}
                      shows={(answer) => byId.has(answer.entry.id)}
                      unavailable={unavailable}
                    />
                  }
                />
              ) : (
                <EntryBody entry={entry} byId={byId} />
              )}
            </article>
          </li>
        )
      })}
    </ol>
  )
}
