import { cn } from "cn"
import { PlugZap } from "lucide-react"
import type { ConnectionProblem } from "../../lib/connection.ts"

/** The notice's id: an action that waits for the connection points at it (`aria-describedby`). */
export const connectionNoticeId = "connection-notice"

/**
 * A line at the top of the main area while the page is not connected to the
 * Agent Manager: what is wrong, in plain words, and what to do. Every page
 * that waits for the Agent Manager says why under it.
 */
export function ConnectionNotice({ problem }: { readonly problem: ConnectionProblem | undefined }) {
  if (problem === undefined) return null
  return (
    <div
      id={connectionNoticeId}
      role="status"
      className={cn(
        "flex shrink-0 gap-2 border-b px-4 py-2 text-sm",
        problem.bad ? "bg-amber-50 dark:bg-amber-950/40" : "bg-muted/50"
      )}
    >
      <PlugZap
        aria-hidden
        className={cn(
          "mt-0.5 size-4 shrink-0",
          problem.bad ? "text-amber-700 dark:text-amber-500" : "text-muted-foreground"
        )}
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="font-medium">{problem.title}</p>
        {problem.detail === undefined ? null : (
          <p className="text-xs wrap-anywhere text-muted-foreground">{problem.detail}</p>
        )}
      </div>
    </div>
  )
}
