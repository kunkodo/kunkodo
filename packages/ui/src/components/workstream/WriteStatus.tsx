import type { DecisionEventState, DecisionWriteState } from "@kunkodo/client"
import type { EntryId } from "@kunkodo/protocol"
import { useDecisionEvents } from "../../hooks/useDecisions.ts"
import { useCoordinator } from "../../hooks/useWorkstreams.ts"
import { eventLine, eventsOf, writeFailure } from "../../lib/decisionReview.ts"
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

function EventStatus({
  state,
  unavailable
}: {
  readonly state: DecisionEventState
  readonly unavailable: string | undefined
}) {
  const coordinator = useCoordinator()
  const retry = state.status === "failed" || state.status === "sent-but-unconfirmed"
  return (
    <p
      role="status"
      className={
        state.status === "failed"
          ? "flex flex-wrap items-center gap-2 text-xs text-destructive"
          : "flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
      }
    >
      {eventLine(state)}
      {retry ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={unavailable !== undefined}
          focusableWhenDisabled
          title={unavailable}
          onClick={() =>
            void coordinator.retryDecisionEvent(state.writeKey, state.event.decisionId)
          }
        >
          Tell the agent again
        </Button>
      ) : null}
    </p>
  )
}

/**
 * Where the engineer's review or decision stands, from the client's keyed
 * state (0016): sending; sent and not shown by the feed yet, with Retry when
 * no reply came; failed, with Retry where sending it again could help and
 * Dismiss; and, once confirmed, whether each agent was told, with a retry of
 * its own (0018). Retry sends exactly what was submitted, under its key.
 */
export function WriteStatus({
  write,
  decisionId,
  unavailable
}: {
  readonly write: DecisionWriteState | undefined
  /** Only this decision's event; all of the write's events when absent. */
  readonly decisionId?: EntryId | undefined
  /** Why Retry waits, such as the Coordinator being unavailable. */
  readonly unavailable?: string | undefined
}) {
  const coordinator = useCoordinator()
  const events = useDecisionEvents()
  if (write === undefined) return null
  const key = write.input.idempotencyKey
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
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => coordinator.dismissDecisionWrite(key)}
              >
                Dismiss
              </Button>
            </span>
          </AlertDescription>
        </Alert>
      )
    }
    case "confirmed": {
      const told = eventsOf(events, key, decisionId)
      return told.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          {told.map((state) => (
            <EventStatus
              key={`${state.writeKey}:${state.event.decisionId}`}
              state={state}
              unavailable={undefined}
            />
          ))}
        </div>
      )
    }
  }
}
