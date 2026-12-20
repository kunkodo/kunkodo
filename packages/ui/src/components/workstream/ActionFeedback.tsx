import type { ActionState } from "../../hooks/useWorkstreamAction.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"

/**
 * How the engineer's latest workstream action went, below its control:
 * nothing while it is sent (the control says so), a quiet line when it was
 * answered but the feed has not shown it yet, the refusal when the
 * Coordinator refused it, and Retry only when the reply was lost.
 */
export function ActionFeedback({
  state,
  onRetry,
  unavailable,
  retryNote,
  unconfirmed = "Sent. The Workstream Coordinator's feed has not shown it yet."
}: {
  readonly state: ActionState<unknown, unknown> | undefined
  readonly onRetry?: (() => void) | undefined
  /** Why Retry waits, such as the Coordinator being unavailable: the key is kept. */
  readonly unavailable?: string | undefined
  /** What Retry sends, when that is not what the control now holds. */
  readonly retryNote?: string | undefined
  /** What the quiet line says for this action. */
  readonly unconfirmed?: string
}) {
  if (state === undefined || state.status === "sending") return null
  if (state.status === "unconfirmed")
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {unconfirmed}
      </p>
    )
  const { failure } = state
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {failure.message}
        {failure.kind === "lost" && onRetry !== undefined ? (
          <div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="mt-1.5"
              disabled={unavailable !== undefined}
              focusableWhenDisabled
              title={unavailable}
              onClick={onRetry}
            >
              Retry
            </Button>
            {retryNote === undefined ? null : <p className="mt-1.5">{retryNote}</p>}
          </div>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
