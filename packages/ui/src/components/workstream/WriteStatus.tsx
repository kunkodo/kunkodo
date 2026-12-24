import {
  decisionEvents,
  isDecisionEvent,
  isOutstanding,
  type DecisionEventRow,
  type DecisionWriteState,
  type EventRow,
  staleEvents
} from "@kunkodo/client"
import type { EntryId } from "@kunkodo/protocol"
import { Link } from "@tanstack/react-router"
import { type ReactNode, useRef } from "react"
import { useStore } from "../../AppContext.tsx"
import { useDecisionEvents, useStaleEvents } from "../../hooks/useDecisions.ts"
import { useFocusFallback } from "../../hooks/useFocusFallback.ts"
import { useSessionSummaries } from "../../hooks/useLists.ts"
import { useSessionPlaces, useTeammate } from "../../hooks/useTeam.ts"
import { useWorkstreamAction } from "../../hooks/useWorkstreamAction.ts"
import { useCoordinator } from "../../hooks/useWorkstreams.ts"
import { eventLine, writeFailure } from "../../lib/decisionReview.ts"
import { capital, ownedSession } from "../../lib/team.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"

const sendingText = (write: DecisionWriteState) => {
  const { entry } = write.input
  if (entry.type === "decision") return "Writing the decision…"
  return entry.verdict === "approve" ? "Approving…" : "Disputing…"
}

const sentText = (write: DecisionWriteState) =>
  write.input.entry.type === "decision"
    ? "Decision sent. The Workstream Coordinator's feed has not shown it yet."
    : "Review sent. The Workstream Coordinator's feed has not shown it yet."

/** What the event is of, by the teammate whose word it was where it was not the reader's. */
const eventKind = (state: EventRow, teammate: string | undefined) =>
  state.event.type === "decision_superseded"
    ? `${teammate === undefined ? "Your" : `${teammate}'s`} supersede`
    : state.event.type === "decision_disputed"
      ? `${teammate === undefined ? "Your" : `${teammate}'s`} dispute`
      : state.event.type === "decision_stale"
        ? "The checker's finding that it is stale"
        : "The event"

/**
 * One event's delivery as the Coordinator records it, and Dismiss for one
 * not delivered: keyed by the event, sent only while the events feed is live
 * to confirm it, and settled by that feed.
 */
export function EventStatus({
  state,
  label,
  unavailable,
  recipient = true
}: {
  readonly state: EventRow
  /** What the event concerns, where the decision is not beside it. */
  readonly label?: ReactNode
  readonly unavailable: string | undefined
  /** Whether to name the session it was for: not on that session's own page. */
  readonly recipient?: boolean
}) {
  const coordinator = useCoordinator()
  const { sessions } = useSessionSummaries()
  const teammateOf = useTeammate()
  const { owner } = useSessionPlaces().place(state.sessionId)
  // By its title, by its member and machine for one elsewhere, or by the end
  // of its id for one this machine does not list.
  const session = recipient
    ? (sessions.find(({ id }) => id === state.sessionId)?.title ??
      (owner === undefined ? `Session ${state.sessionId.slice(-8)}` : capital(ownedSession(owner))))
    : undefined
  const teammate = isDecisionEvent(state) ? teammateOf(state.event.author) : undefined
  const action = useWorkstreamAction(`dismiss-event:${state.id}`, coordinator.dismissEvent)
  const { status } = useStore(coordinator.eventState)
  const blocked =
    unavailable ??
    (status === "live" ? undefined : "Waiting for the Workstream Coordinator's events to catch up.")
  const undelivered = state.delivery.type === "undelivered"
  const awaitingFeed = action.state?.status === "unconfirmed"
  return (
    <div
      role="status"
      className={
        undelivered
          ? "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-destructive"
          : "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
      }
    >
      <span>
        {label === undefined ? eventKind(state, teammate) : label}: {eventLine(state.delivery)}
      </span>
      {session === undefined ? null : (
        <span className="text-muted-foreground">
          <span className="sr-only">To the session </span>
          <Link
            to="/sessions/$sessionId"
            params={{ sessionId: state.sessionId }}
            className="underline underline-offset-2 hover:text-foreground"
          >
            {session}
          </Link>
        </span>
      )}
      {undelivered ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={blocked !== undefined || action.sending || awaitingFeed}
          focusableWhenDisabled
          title={blocked}
          aria-label={
            session === undefined || action.sending
              ? undefined
              : `${action.retry ? "Retry dismissal of" : "Dismiss"} the event for ${session}`
          }
          onClick={() =>
            void action.run(
              action.state?.input ?? {
                eventId: state.id,
                idempotencyKey: crypto.randomUUID()
              }
            )
          }
        >
          {action.sending ? "Dismissing…" : action.retry ? "Retry dismissal" : "Dismiss"}
        </Button>
      ) : null}
      {undelivered && action.state?.status === "failed" ? (
        <span>{action.state.failure.message}</span>
      ) : null}
      {undelivered && awaitingFeed ? (
        <span>Dismissal sent. Waiting for the Workstream Coordinator’s feed.</span>
      ) : null}
    </div>
  )
}

/**
 * Whether the agent of a decision was told of the engineer's dispute or
 * supersede (0018), whatever became of the review or form that sent it:
 * every event still outstanding and each session's latest delivery.
 */
export function DecisionEventStatus({
  decisionId,
  unavailable
}: {
  readonly decisionId: EntryId
  readonly unavailable?: string | undefined
}) {
  const shown = decisionEvents(decisionId, useDecisionEvents())
  const root = useRef<HTMLDivElement>(null)
  // A dismissed delivery loses its button: the keyboard goes to the next one.
  const focus = useFocusFallback(root)
  if (shown.length === 0) return null
  return (
    <div
      ref={root}
      tabIndex={-1}
      data-rows="deliveries"
      aria-label="Deliveries to the agents"
      role="group"
      className="flex flex-col gap-1 outline-none"
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      {shown.map((state) => (
        <div key={state.id} data-row>
          <EventStatus state={state} unavailable={unavailable} />
        </div>
      ))}
    </div>
  )
}

/**
 * Whether the agents that follow a decision were told that a checker found
 * it upended (evidence-pointers-jira 0003), apart from the engineer's own
 * disputes and supersedes (0015): every such event still outstanding and
 * each session's latest, with Dismiss for one not delivered.
 */
export function StaleEventStatus({
  decisionId,
  unavailable
}: {
  readonly decisionId: EntryId
  readonly unavailable?: string | undefined
}) {
  const all = staleEvents(decisionId, useStaleEvents())
  const latest = new Map(all.map((row) => [row.sessionId, row.id]))
  const shown = all.filter(
    (row) =>
      row.delivery.type === "pending" ||
      row.delivery.type === "undelivered" ||
      latest.get(row.sessionId) === row.id
  )
  const root = useRef<HTMLDivElement>(null)
  // A dismissed delivery loses its button: the keyboard goes to the next one.
  const focus = useFocusFallback(root)
  if (shown.length === 0) return null
  return (
    <div
      ref={root}
      tabIndex={-1}
      data-rows="stale-deliveries"
      aria-label="The checker's finding, told to the agents"
      role="group"
      className="flex flex-col gap-1 outline-none"
      onFocus={focus.onFocus}
      onBlur={focus.onBlur}
    >
      {shown.map((state) => (
        <div key={state.id} data-row>
          <EventStatus state={state} unavailable={unavailable} />
        </div>
      ))}
    </div>
  )
}

/** Every event still outstanding, each named by its decision: for a page without the log. */
export function OutstandingEvents({
  name,
  unavailable
}: {
  readonly name: (state: DecisionEventRow) => ReactNode
  readonly unavailable?: string | undefined
}) {
  const outstanding = useDecisionEvents().filter(isOutstanding)
  if (outstanding.length === 0) return null
  return (
    <ul aria-label="Agents not told yet" className="flex flex-col gap-1.5">
      {outstanding.map((state) => (
        <li key={state.id}>
          <EventStatus state={state} label={name(state)} unavailable={unavailable} />
        </li>
      ))}
    </ul>
  )
}

/**
 * Where the engineer's review or decision stands, from the client's keyed
 * state (0016): sending; sent and not shown by the feed yet, with Retry when
 * no reply came; failed, with Retry where sending it again could help and
 * Dismiss. Retry sends exactly what was submitted, under its key; the
 * Coordinator refuses a review that a newer one of its decisions overtook
 * (`ReviewConflict`), which is then shown as failed, with Dismiss.
 */
export function WriteStatus({
  write,
  unavailable
}: {
  readonly write: DecisionWriteState | undefined
  /** Why Retry waits, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}) {
  const coordinator = useCoordinator()
  if (write === undefined) return null
  const key = write.input.idempotencyKey
  const dismiss = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      onClick={() => coordinator.dismissDecisionWrite(key)}
    >
      Dismiss
    </Button>
  )
  // Sent exactly as submitted, under its key: the Coordinator answers a write
  // already made with its receipt, and refuses a review a newer one overtook.
  const retry = () => void coordinator.retryDecisionWrite(key)?.catch(() => {})
  const retryButton = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={unavailable !== undefined}
      focusableWhenDisabled
      title={unavailable}
      onClick={retry}
    >
      Retry
    </Button>
  )
  switch (write.status) {
    case "sending":
      return (
        <p role="status" className="text-xs text-muted-foreground">
          {sendingText(write)}
        </p>
      )
    case "sent-but-unconfirmed":
      return write.answer === undefined ? (
        <div role="status" className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-muted-foreground">
            No reply came from the Workstream Coordinator, so it is not known whether it was saved.
            Retry sends the same {write.input.entry.type === "decision" ? "decision" : "review"},
            which is never written twice.
          </p>
          {retryButton}
        </div>
      ) : (
        <p role="status" className="text-xs text-muted-foreground">
          {sentText(write)}
        </p>
      )
    case "failed": {
      const failure = writeFailure(write.cause)
      return (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col items-start gap-1.5">
            <span>{failure.message}</span>
            <span className="flex gap-2">
              {failure.retry ? retryButton : null}
              {dismiss}
            </span>
          </AlertDescription>
        </Alert>
      )
    }
    case "confirmed":
      // What became of telling the agent is the decision's (`DecisionEventStatus`).
      return null
  }
}
