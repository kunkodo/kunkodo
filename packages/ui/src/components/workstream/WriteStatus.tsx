import type { DecisionEventState, DecisionWriteState } from "@kunkodo/client"
import type { EntryId } from "@kunkodo/protocol"
import { type EntryRow, reviewOvertaken } from "@kunkodo/client"
import { useLiveQuery } from "@tanstack/react-db"
import type { ReactNode } from "react"
import { useDecisionEvents, useDecisionWrites } from "../../hooks/useDecisions.ts"
import { useCoordinator } from "../../hooks/useWorkstreams.ts"
import {
  decisionEventsShown,
  eventLine,
  isOutstanding,
  retryBlock,
  writeFailure
} from "../../lib/decisionReview.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"

/** Why Retry is not offered once a newer review of its decisions is in the log (0016). */
const overtakenReason =
  "A newer review of these decisions is in the log, so Retry would undo it. Dismiss this one and review anew."

const sendingText = (write: DecisionWriteState) => {
  const { entry } = write.input
  if (entry.type === "decision") return "Writing the decision…"
  return entry.verdict === "approve" ? "Approving…" : "Disputing…"
}

const sentText = (write: DecisionWriteState) =>
  write.input.entry.type === "decision"
    ? "Decision sent. The Workstream Coordinator's feed has not shown it yet."
    : "Review sent. The Workstream Coordinator's feed has not shown it yet."

const eventKind = (state: DecisionEventState) =>
  state.event.type === "decision_superseded" ? "Your supersede" : "Your dispute"

function EventStatus({
  state,
  label,
  unavailable
}: {
  readonly state: DecisionEventState
  /** What the event concerns, where the decision is not beside it. */
  readonly label?: ReactNode
  readonly unavailable: string | undefined
}) {
  const coordinator = useCoordinator()
  const actionable = state.status === "failed" || state.status === "sent-but-unconfirmed"
  const { writeKey, event } = state
  return (
    <div
      role="status"
      className={
        state.status === "failed"
          ? "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-destructive"
          : "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
      }
    >
      <span>
        {label === undefined ? eventKind(state) : label}: {eventLine(state)}
      </span>
      {actionable ? (
        <>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={unavailable !== undefined}
            focusableWhenDisabled
            title={unavailable}
            onClick={() => void coordinator.retryDecisionEvent(writeKey, event.decisionId)}
          >
            Tell the agent again
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => coordinator.dismissDecisionEvent(writeKey, event.decisionId)}
          >
            Dismiss
          </Button>
        </>
      ) : null}
    </div>
  )
}

/**
 * Whether the agent of a decision was told of the engineer's dispute or
 * supersede (0018), whatever became of the review or form that sent it:
 * every event still outstanding, with "Tell the agent again" and Dismiss,
 * then the latest delivered or skipped one.
 */
export function DecisionEventStatus({
  decisionId,
  unavailable
}: {
  readonly decisionId: EntryId
  readonly unavailable?: string | undefined
}) {
  const shown = decisionEventsShown(useDecisionEvents(), decisionId)
  if (shown.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      {shown.map((state) => (
        <EventStatus key={state.writeKey} state={state} unavailable={unavailable} />
      ))}
    </div>
  )
}

/** Every event still outstanding, each named by its decision: for a page without the log. */
export function OutstandingEvents({
  name,
  unavailable
}: {
  readonly name: (state: DecisionEventState) => ReactNode
  readonly unavailable?: string | undefined
}) {
  const outstanding = useDecisionEvents().filter(isOutstanding)
  if (outstanding.length === 0) return null
  return (
    <ul aria-label="Agents not told yet" className="flex flex-col gap-1.5">
      {outstanding.map((state) => (
        <li key={`${state.writeKey}:${state.event.decisionId}`}>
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
 * Dismiss. Retry sends exactly what was submitted, under its key, and waits
 * while it would overlap or undo a newer review of the same decisions.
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
  const writes = useDecisionWrites()
  const { data } = useLiveQuery(() => coordinator.entries)
  if (write === undefined) return null
  const key = write.input.idempotencyKey
  const overtaken = reviewOvertaken(write, (data as ReadonlyArray<EntryRow> | undefined) ?? [])
  const blocked = overtaken ? overtakenReason : retryBlock(writes, write)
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
  const retry = () => void coordinator.retryDecisionWrite(key)?.catch(() => {})
  const retryButton = (
    <>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={unavailable !== undefined || blocked !== undefined}
        focusableWhenDisabled
        title={unavailable ?? blocked}
        aria-describedby={blocked === undefined ? undefined : `retry-block-${key}`}
        onClick={retry}
      >
        Retry
      </Button>
      {blocked === undefined ? null : (
        <span id={`retry-block-${key}`} className="text-xs">
          {blocked}
        </span>
      )}
    </>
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
          <span className="flex flex-wrap items-center gap-2">
            {retryButton}
            {overtaken ? dismiss : null}
          </span>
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
