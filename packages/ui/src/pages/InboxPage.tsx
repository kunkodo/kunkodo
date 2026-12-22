import {
  isOutstanding,
  type DecisionInboxItem,
  type EntryRow,
  type SessionInboxItem
} from "@kunkodo/client"
import type { EntryId, SessionId, SessionSummary, WorkstreamId } from "@kunkodo/protocol"
import { useLiveQuery } from "@tanstack/react-db"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { type ReactNode, useId, useMemo } from "react"
import { useApp } from "../AppContext.tsx"
import { useDraft } from "../AppMemory.tsx"
import { Markdown } from "../components/session/Markdown.tsx"
import {
  Badge,
  CheckResults,
  type EntryRefRender,
  needsReviewStyle,
  ReviewReasons,
  StatusBadge
} from "../components/workstream/DecisionParts.tsx"
import { ReviewForm } from "../components/workstream/ReviewForm.tsx"
import { OutstandingEvents, WriteStatus } from "../components/workstream/WriteStatus.tsx"
import {
  useDecisionEvents,
  useDecisionWrites,
  useReviewDraft,
  useTellAgentOffer
} from "../hooks/useDecisions.ts"
import { useInbox } from "../hooks/useInbox.ts"
import { useSessionSummaries } from "../hooks/useLists.ts"
import { useCoordinator, useWorkstreams, useWorkstreamsBlocked } from "../hooks/useWorkstreams.ts"
import { agentName } from "../lib/agents.ts"
import { decisionName, latestReview, reviewPending } from "../lib/decisionReview.ts"
import { isTagged } from "../lib/errors.ts"
import { sessionTitle } from "../lib/sessions.ts"
import { Page } from "./Page.tsx"

const none: ReadonlyArray<never> = []

/** Why the inbox may be out of date: its decisions come from the log the cache last read. */
export const inboxAsLastRead =
  "The Workstream Coordinator's log is not live, so these decisions are as last read and may be out of date."

const linkClass = "underline underline-offset-2 hover:text-foreground"

/** To an entry in its workstream's log, from another page. */
const toEntry =
  (workstreamId: WorkstreamId): EntryRefRender =>
  (id, children) => (
    <Link
      to="/workstreams/$workstreamId"
      params={{ workstreamId }}
      hash={`entry-${id}`}
      className={linkClass}
    >
      {children}
    </Link>
  )

/** The session list as the page has it: until it is read, a session missing from it is not known. */
interface SessionList {
  readonly sessions: ReadonlyArray<SessionSummary>
  readonly ready: boolean
}

/**
 * A session by its title once the list has it. One the list, once read, lacks,
 * as when a decision arrives before its session's row, is asked of the Agent
 * Manager,
 * and is "not on this machine" only once it says it has no such session
 * (client 0019); until then it is "a session".
 */
function SessionName({
  sessionId,
  list
}: {
  readonly sessionId: string
  readonly list: SessionList
}) {
  const { client } = useApp()
  const listed = list.sessions.find((session) => session.id === sessionId)
  const asked = useQuery({
    queryKey: ["session", sessionId],
    queryFn: ({ signal }) => client.getSession({ sessionId: sessionId as SessionId }, signal),
    // Only once the list is read: until then, missing from it means nothing.
    enabled: list.ready && listed === undefined,
    retry: false
  })
  const known = listed ?? asked.data
  const missing = isTagged(asked.error) && asked.error._tag === "SessionNotFound"
  return known ? (
    <Link to="/sessions/$sessionId" params={{ sessionId }} className={linkClass}>
      {sessionTitle(known)}
    </Link>
  ) : (
    <span title={sessionId}>{missing ? "a session not on this machine" : "a session"}</span>
  )
}

const sessionName = (sessionId: string, { sessions }: SessionList) => {
  const known = sessions.find((session) => session.id === sessionId)
  return known === undefined ? "a session" : sessionTitle(known)
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** What a session waits for: its permission requests and questions, or its answer. */
const waitingFor = (session: SessionSummary) => {
  const parts = [
    session.pendingPermissions > 0
      ? plural(session.pendingPermissions, "permission request", "permission requests")
      : undefined,
    session.pendingQuestions > 0
      ? plural(session.pendingQuestions, "question", "questions")
      : undefined
  ].filter((part) => part !== undefined)
  return parts.length === 0 ? "Waiting for you" : parts.join(" · ")
}

function SessionRequests({ items }: { readonly items: ReadonlyArray<SessionInboxItem> }) {
  return (
    <section aria-labelledby="inbox-sessions" className="flex flex-col gap-2">
      <h2 id="inbox-sessions" className="text-sm font-semibold">
        Sessions waiting for you
      </h2>
      <ul aria-labelledby="inbox-sessions" className="flex flex-col divide-y rounded-lg border">
        {items.map(({ id, session }) => (
          <li key={id} className="flex flex-wrap items-baseline gap-x-2 px-3 py-2 text-sm">
            <Link
              to="/sessions/$sessionId"
              params={{ sessionId: session.id }}
              className="font-medium underline-offset-2 hover:underline"
            >
              {sessionTitle(session)}
            </Link>
            <span className="text-xs text-muted-foreground">
              {agentName(session.agent)} · {waitingFor(session)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * One checked or open interval of a session's decisions awaiting review, or
 * the approved decisions a session's turn upended, as the checker found
 * (evidence-pointers-jira 0015), under that turn. Each decision is selected unless the
 * engineer unticks it; one review covers the selection. A decision whose
 * review is under way is left out of the next until it is answered.
 */
function DecisionItem({
  item,
  itemKey,
  find,
  list,
  workstreamTitle,
  unavailable
}: {
  readonly item: DecisionInboxItem
  /** Its key across regrouping, as a check arrives (`inboxItemKey`). */
  readonly itemKey: string
  readonly list: SessionList
  readonly find: (id: EntryId) => EntryRow | undefined
  readonly workstreamTitle: string | undefined
  readonly unavailable: string | undefined
}) {
  const id = useId()
  const writes = useDecisionWrites()
  // Kept by the session's interval, so that a check arriving keeps them.
  const draft = useReviewDraft(`inbox:${itemKey}`)
  // The decisions the engineer unticked, by decision, whatever item they are
  // in: any that arrive later start selected.
  const [unselected, setUnselected] = useDraft<ReadonlyArray<EntryId>>("inbox:unselected", none)
  const entryRef = toEntry(item.workstreamId)
  const rows = item.decisions.map((decision) => {
    const latest = latestReview(writes, decision.entry.id)
    return { ...decision, latest, pending: reviewPending(writes, decision.entry.id) }
  })
  const selected = rows.filter(({ entry, pending }) => !pending && !unselected.includes(entry.id))
  const { offer, waiting } = useTellAgentOffer(selected.map(({ entry }) => entry))
  const blocked =
    unavailable ?? (selected.length === 0 ? "Select at least one decision." : undefined) ?? waiting
  const heading = `${id}-heading`
  const title =
    item.type === "unchecked"
      ? "Decisions awaiting a check"
      : item.type === "stale"
        ? `Upended by turn ${item.turn}`
        : `Checked turn ${item.turn}`
  const sessionRef = (sessionId: string) => <SessionName sessionId={sessionId} list={list} />
  return (
    <article aria-labelledby={heading} className="flex flex-col gap-3 rounded-lg border p-3">
      <header className="flex flex-col gap-0.5">
        <h3 id={heading} className="text-sm font-medium">
          {title}
        </h3>
        <p className="flex flex-wrap gap-x-1 text-xs text-muted-foreground">
          {item.type === "stale" ? (
            <span>
              The checker found that turn {item.turn} of{" "}
              <SessionName sessionId={item.sessionId} list={list} /> upended decisions you had
              approved, in
            </span>
          ) : (
            <>
              <span>From</span>
              <SessionName sessionId={item.sessionId} list={list} />
              <span>in</span>
            </>
          )}
          <Link
            to="/workstreams/$workstreamId"
            params={{ workstreamId: item.workstreamId }}
            className={linkClass}
          >
            {workstreamTitle ?? "a workstream not read yet"}
          </Link>
        </p>
      </header>
      {item.type === "checked"
        ? item.reports.map((report) => <Markdown key={report.id} text={report.body.text} />)
        : null}
      {item.type === "checked" || item.type === "stale"
        ? item.checks.map((check) => (
            <div key={check.id} className="flex flex-col gap-1 rounded-md bg-muted/50 px-3 py-2">
              <h4 className="text-xs font-medium">
                Check{" "}
                {check.session === undefined ? null : (
                  <span className="font-normal text-muted-foreground">
                    by <SessionName sessionId={check.session.id} list={list} />
                  </span>
                )}
              </h4>
              <CheckResults body={check.body} find={find} entryRef={entryRef} showSubject={false} />
            </div>
          ))
        : null}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">
          {plural(rows.length, "decision to review", "decisions to review")}
        </legend>
        {rows.map(({ entry, state, latest, pending }) => (
          <div key={entry.id} className="flex flex-col gap-1 border-l-2 pl-2.5">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-3.5 shrink-0 accent-primary"
                checked={!pending && !unselected.includes(entry.id)}
                disabled={pending}
                onChange={(event) => {
                  const keep = event.target.checked
                  setUnselected((before) =>
                    keep
                      ? before.filter((other) => other !== entry.id)
                      : [...before.filter((other) => other !== entry.id), entry.id]
                  )
                }}
              />
              <span className="min-w-0 font-medium wrap-anywhere">{decisionName(entry)}</span>
            </label>
            <div className="flex flex-wrap items-center gap-1.5 pl-5.5">
              <StatusBadge status={state.status} />
              <Badge className={needsReviewStyle}>Needs review</Badge>
              <span className="text-xs">{entryRef(entry.id, "In the log")}</span>
            </div>
            <div className="flex flex-col gap-1 pl-5.5">
              <ReviewReasons
                decisionId={entry.id}
                state={state}
                find={find}
                entryRef={entryRef}
                sessionRef={sessionRef}
              />
              <WriteStatus write={latest} unavailable={unavailable} />
            </div>
          </div>
        ))}
      </fieldset>
      <ReviewForm
        label={
          item.type === "stale"
            ? `Review the decisions turn ${item.turn} of ${sessionName(item.sessionId, list)} upended`
            : `Review the decisions from ${sessionName(item.sessionId, list)} through turn ${item.turn}`
        }
        comment={draft.comment}
        onComment={draft.setComment}
        offer={offer}
        tell={draft.tell}
        onTell={draft.setTell}
        count={selected.length}
        blocked={blocked}
        problems={draft.problems}
        onSubmit={(verdict) => {
          if (blocked !== undefined || offer === undefined) return
          void draft.submit({
            workstreamId: item.workstreamId,
            verdict,
            targets: selected.map(({ entry }) => entry.id),
            tellAgent: offer.offered && draft.tell
          })
        }}
      />
    </article>
  )
}

/**
 * The agents not told yet of the engineer's disputes and supersedes, each by
 * its decision. Undelivered events can be dismissed after the review leaves
 * the inbox.
 */
function OutstandingEventsSection({
  find,
  unavailable
}: {
  readonly find: (id: EntryId) => EntryRow | undefined
  readonly unavailable: string | undefined
}) {
  const outstanding = useDecisionEvents().some(isOutstanding)
  if (!outstanding) return null
  return (
    <Section id="inbox-events" title="Agents not told yet">
      <OutstandingEvents
        unavailable={unavailable}
        name={({ event }) =>
          toEntry(event.workstreamId)(event.decisionId, decisionName(find(event.decisionId)))
        }
      />
    </Section>
  )
}

function Section({
  id,
  title,
  children
}: {
  readonly id: string
  readonly title: string
  readonly children: ReactNode
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-sm font-semibold">
        {title}
      </h2>
      {children}
    </section>
  )
}

/**
 * The inbox (0005, 0017): what waits for the engineer. The sessions waiting
 * for an answer, as links to them, alongside checked and open intervals
 * with decisions still to review, newest first. Reviewed here, the decisions leave
 * as their review is confirmed. While the Coordinator's log is not live, the
 * decisions are as last read, which the page says.
 */
export function InboxPage() {
  const coordinator = useCoordinator()
  const { decisions, requests, entryStatus, ready } = useInbox()
  const list = useSessionSummaries()
  const { workstreams } = useWorkstreams()
  const blocked = useWorkstreamsBlocked()
  const { data } = useLiveQuery(() => coordinator.entries)
  const byId = useMemo(
    () =>
      new Map(
        ((data as ReadonlyArray<EntryRow> | undefined) ?? none).map((entry) => [
          entry.id as EntryId,
          entry
        ])
      ),
    [data]
  )
  const find = (id: EntryId) => byId.get(id)
  const titles = new Map(workstreams.map((workstream) => [workstream.id, workstream.title]))
  const outstanding = useDecisionEvents().some(isOutstanding)
  const empty = decisions.length === 0 && requests.length === 0 && !outstanding
  return (
    <Page
      title="Inbox"
      description="Decisions waiting for your review, and sessions waiting for your answer."
      className="max-w-3xl"
    >
      {entryStatus === "live" ? null : (
        <p role="status" className="rounded-md border px-3 py-2 text-sm text-muted-foreground">
          {inboxAsLastRead}
        </p>
      )}
      {requests.length === 0 ? null : <SessionRequests items={requests} />}
      {decisions.length === 0 ? null : (
        <Section id="inbox-decisions" title="Decisions to review">
          {decisions.map((item) => {
            const itemKey = item.key
            return (
              <DecisionItem
                key={itemKey}
                itemKey={itemKey}
                item={item}
                find={find}
                list={list}
                workstreamTitle={titles.get(item.workstreamId)}
                unavailable={blocked}
              />
            )
          })}
        </Section>
      )}
      <OutstandingEventsSection find={find} unavailable={blocked} />
      {empty ? (
        <p className="text-sm text-muted-foreground">
          {ready ? "Nothing waits for you." : "Loading the inbox…"}
        </p>
      ) : null}
    </Page>
  )
}
