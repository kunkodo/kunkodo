import type { Connection, FeedStatus } from "@kunkodo/client"
import { cn } from "cn"
import type { AgentManagerStatus } from "../../HostConfig.ts"
import { type ConnectionTone, connectionLine } from "../../lib/connection.ts"
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx"

export interface ConnectionStateProps {
  /** The page's own connection to the Agent Manager. */
  readonly connection: Connection
  /** The session list's feed. Mentioned only while the connection is live. */
  readonly list: FeedStatus
  /** What the desktop app's main process says, when there is one. */
  readonly agentManager?: AgentManagerStatus | undefined
  /**
   * Whether the tooltip starts open. It stays uncontrolled: hover, focus and
   * Escape open and close it as usual. For a picture of the tooltip that does
   * not depend on a simulated hover.
   */
  readonly defaultTooltipOpen?: boolean | undefined
}

// Emerald and amber at -600: -500 is under 3:1 against the light sidebar.
const dot: Record<ConnectionTone, string> = {
  good: "bg-emerald-600",
  busy: "bg-muted-foreground motion-safe:animate-pulse",
  retrying: "bg-amber-600",
  bad: "bg-destructive",
  off: "border border-muted-foreground"
}

/**
 * Where the page is with the Agent Manager, in one line at the foot of the
 * sidebar: a dot and a short phrase that never wraps, with a muted detail
 * that is cut short first (the phrase only if it still does not fit). The
 * line is the glance; the notice above the main area explains and offers
 * what to do, in the same order (`connectionLine`).
 * Only the phrase is a live region, so it is announced once per change.
 *
 * Hovering or focusing the row shows the whole line, with what was cut short
 * and why, in a tooltip. The tooltip is for sight only, as Base UI's are: it
 * is no live region and nothing points to it, so a screen reader, which
 * already reads the row's phrase, context and detail, hears nothing twice.
 * The row is the trigger, rendered as a plain element rather than a button,
 * so that the live region does not sit inside a control.
 */
export function ConnectionState({
  connection,
  list,
  agentManager,
  defaultTooltipOpen = false
}: ConnectionStateProps) {
  const line = connectionLine(connection, list, agentManager)
  return (
    <Tooltip defaultOpen={defaultTooltipOpen}>
      <TooltipTrigger
        render={<div />}
        tabIndex={0}
        className="flex h-7 min-w-0 items-center gap-2 rounded-md pl-3 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        data-tone={line.tone}
        data-testid="connection-row"
      >
        {/*
          In the session rows' icon column (their padding, their icon's size),
          so that the phrase lines up with the session titles. No padding on
          the right: the footer's is enough, and the phrases need the room at
          the sidebar's narrowest (200px).
        */}
        <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center">
          <span className={cn("size-1.5 rounded-full", dot[line.tone])} />
        </span>
        <span
          role="status"
          aria-label="Connection to the Agent Manager"
          className="min-w-0 truncate text-foreground"
        >
          <span data-testid="connection">{line.text}</span>
          {line.context === undefined ? null : <span className="sr-only">{line.context}</span>}
        </span>
        {line.detail === undefined ? null : (
          <span data-testid="connection-detail" className="min-w-0 flex-1 truncate">
            {line.detail}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent side="top" align="start" data-testid="connection-tooltip">
        {line.title}
      </TooltipContent>
    </Tooltip>
  )
}
