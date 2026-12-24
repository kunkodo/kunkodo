import type { TeamActionState } from "@kunkodo/client"
import { capital, teamProblem } from "../../lib/team.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"

/**
 * How the engineer's latest change of one member, machine or invitation went
 * (team-coordinator 0028), under its control: nothing once it is confirmed,
 * which its row shows. A change that could not be confirmed is not a failed
 * one: Retry sends exactly it, under its key, and goes once the team's record
 * shows what it asked for.
 */
export function TeamActionLine({
  action,
  name,
  shown = false,
  unavailable,
  forbidden,
  onRetry,
  onDismiss
}: {
  readonly action: TeamActionState
  /** What it does, in words (`teamActionName`). */
  readonly name: string
  /** Whether the team's record has what an unconfirmed one asked for. */
  readonly shown?: boolean
  readonly unavailable?: string | undefined
  /** Why the engineer cannot make this change any more: said in place of Retry. */
  readonly forbidden?: string | undefined
  readonly onRetry: (key: string) => void
  readonly onDismiss: (key: string) => void
}) {
  const key = action.input.idempotencyKey
  const dismiss = (
    <Button type="button" variant="ghost" size="xs" onClick={() => onDismiss(key)}>
      Dismiss
    </Button>
  )
  const retry = (
    <Button
      type="button"
      variant="outline"
      size="xs"
      disabled={unavailable !== undefined}
      focusableWhenDisabled
      title={unavailable}
      onClick={() => onRetry(key)}
    >
      Retry
    </Button>
  )
  switch (action.status) {
    case "confirmed":
      return null
    case "sending":
    case "confirming":
      return (
        <p role="status" className="text-xs text-muted-foreground">
          {name}: saving…
        </p>
      )
    case "sent-but-unconfirmed":
      return (
        <div role="status" className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-muted-foreground">
            {shown
              ? `${name}: no confirmation came, and the team's record has it now.`
              : `${name}: Kunkodo could not confirm it, so it may have been saved. ${forbidden ?? "Retry sends the same change, which is never made twice."}`}
          </p>
          <span className="flex gap-2">
            {shown || forbidden !== undefined ? null : retry}
            {dismiss}
          </span>
        </div>
      )
    case "failed":
      return (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col items-start gap-1.5">
            <span>
              {capital(name)}: {teamProblem(action)}
              {action.reason === "offline" && forbidden !== undefined ? ` ${forbidden}` : null}
            </span>
            <span className="flex gap-2">
              {action.reason === "offline" && forbidden === undefined ? retry : null}
              {dismiss}
            </span>
          </AlertDescription>
        </Alert>
      )
  }
}
