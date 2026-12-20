import type { EntryRow } from "@kunkodo/client"
import type { DecisionState, Entry, EntryId, SessionSummary, WorkstreamId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { cn } from "cn"
import { MoreHorizontal } from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import {
  subscriptionsCatchingUp,
  useDecisionWrites,
  useReviewDraft,
  useTellAgentOffer
} from "../../hooks/useDecisions.ts"
import { decisionName, latestReview, reviewPending } from "../../lib/decisionReview.ts"
import { sessionTitle } from "../../lib/sessions.ts"
import { authorityLabel, entryKindLabel } from "../../lib/workstreams.ts"
import { Markdown } from "../session/Markdown.tsx"
import { Button, buttonVariants } from "../ui/button.tsx"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "../ui/dropdown-menu.tsx"
import {
  Badge,
  CheckResults,
  type EntryRefRender,
  needsReviewStyle,
  ReviewReasons,
  StatusBadge
} from "./DecisionParts.tsx"
import { LinkList } from "./LinkList.tsx"
import { ReviewForm } from "./ReviewForm.tsx"
import { DecisionEventStatus, WriteStatus } from "./WriteStatus.tsx"

const firstLine = (text: string, limit = 80) => {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

export interface EntryLogProps {
  /** In log order. */
  readonly entries: ReadonlyArray<EntryRow>
  readonly decisions: ReadonlyMap<EntryId, DecisionState>
  /** The Agent Manager's sessions, to name the session an entry was written in. */
  readonly sessions: ReadonlyArray<SessionSummary>
  readonly workstreamId: WorkstreamId
  /** Opens the decision form to supersede the decision. */
  readonly onSupersede: (decisionId: EntryId) => void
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

const entryRef: EntryRefRender = (id, children) => <EntryRef id={id}>{children}</EntryRef>

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      {children}
    </div>
  )
}

/**
 * A decision's review: Review… opens a comment with Approve and Dispute, and
 * "Tell the agent" for a dispute; the menu supersedes it. Where its latest
 * review stands is the client's, shared with the inbox (0016): while one is
 * under way, no other is sent.
 */
function ReviewControls({
  decision,
  workstreamId,
  unavailable,
  onSupersede
}: {
  readonly decision: EntryRow
  readonly workstreamId: WorkstreamId
  readonly unavailable: string | undefined
  readonly onSupersede: (decisionId: EntryId) => void
}) {
  const writes = useDecisionWrites()
  const latest = latestReview(writes, decision.id)
  const draft = useReviewDraft(`decision:${decision.id}`)
  const [open, setOpen] = useState(false)
  const reviewButton = useRef<HTMLButtonElement>(null)
  // Back to the button that opened the form, as a dialog returns focus.
  const close = () => {
    setOpen(false)
    requestAnimationFrame(() => reviewButton.current?.focus())
  }
  const blocked =
    unavailable ??
    (reviewPending(writes, decision.id)
      ? "A review of this decision is waiting for its answer."
      : undefined)
  const offer = useTellAgentOffer(open ? [decision] : [])
  const reviewBlocked = blocked ?? (offer === undefined ? subscriptionsCatchingUp : undefined)
  const send = (verdict: "approve" | "dispute") => {
    if (reviewBlocked !== undefined || offer === undefined) return
    close()
    void draft
      .submit({
        workstreamId,
        verdict,
        targets: [decision.id],
        tellAgent: offer.offered && draft.tell
      })
      .then((sent) => {
        if (!sent) setOpen(true)
      })
  }
  return (
    <div className="flex flex-col gap-2">
      {open ? (
        <ReviewForm
          label={`Review the decision ${firstLine(decisionChoice(decision), 40)}`}
          comment={draft.comment}
          onComment={draft.setComment}
          offer={offer}
          tell={draft.tell}
          onTell={draft.setTell}
          onSubmit={send}
          onCancel={close}
          blocked={reviewBlocked}
          problems={draft.problems}
          autoFocus
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            ref={reviewButton}
            type="button"
            size="xs"
            variant="outline"
            disabled={blocked !== undefined}
            focusableWhenDisabled
            title={blocked}
            onClick={() => setOpen(true)}
          >
            Review…
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`More for the decision ${firstLine(decisionChoice(decision), 40)}`}
              className={buttonVariants({ variant: "ghost", size: "icon-xs" })}
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem
                disabled={unavailable !== undefined}
                onClick={() => onSupersede(decision.id)}
              >
                Supersede…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      <WriteStatus write={latest} unavailable={unavailable} />
    </div>
  )
}

const decisionChoice = (entry: Entry) => (entry.body.type === "decision" ? entry.body.choice : "")

function DecisionBody({
  entry,
  body,
  state,
  byId,
  controls,
  unavailable
}: {
  readonly unavailable: string | undefined
  readonly entry: Entry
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
        {state === undefined ? null : <StatusBadge status={state.status} />}
        {state?.needsReview ? <Badge className={needsReviewStyle}>Needs review</Badge> : null}
        <span className="text-xs text-muted-foreground">
          {authorityLabel(body.authority)}
          {body.sourceTrust === undefined ? "" : ` · ${body.sourceTrust}`}
        </span>
      </div>
      {state?.needsReview ? (
        <ReviewReasons
          decisionId={entry.id}
          state={state}
          find={(id) => byId.get(id)}
          entryRef={entryRef}
        />
      ) : null}
      {state !== undefined && state.supersededBy.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Superseded by{" "}
          {state.supersededBy.map((id, index) => (
            <span key={id}>
              {index === 0 ? "" : ", "}
              <EntryRef id={id}>{decisionName(byId.get(id))}</EntryRef>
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
              <EntryRef id={id}>{decisionName(byId.get(id))}</EntryRef>
            </span>
          ))}
        </p>
      )}
      <LinkList links={body.links} label={`Links of the decision ${firstLine(body.choice, 40)}`} />
      {state === undefined || state.status === "superseded" ? null : controls}
      {/* Whether its agent was told stays, whether or not it can be reviewed now. */}
      <DecisionEventStatus decisionId={entry.id} unavailable={unavailable} />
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
                <EntryRef id={id}>{decisionName(byId.get(id))}</EntryRef>
              </span>
            ))}
          </p>
          {body.text.trim() === "" ? null : <Markdown text={body.text} />}
        </div>
      )
    case "check":
      return <CheckResults body={body} find={(id) => byId.get(id)} entryRef={entryRef} />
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
 * 0011), what supersedes it, whether and why it still needs review (0010),
 * its review, and Supersede in its menu. A check shows its result for each
 * decision and what no decision declares.
 */
export function EntryLog({
  entries,
  decisions,
  sessions,
  workstreamId,
  onSupersede,
  unavailable
}: EntryLogProps) {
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
                  entry={entry}
                  body={entry.body}
                  state={state}
                  byId={byId}
                  unavailable={unavailable}
                  controls={
                    <ReviewControls
                      decision={entry}
                      workstreamId={workstreamId}
                      unavailable={unavailable}
                      onSupersede={onSupersede}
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
