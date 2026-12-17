import type { Connection, FeedStatus } from "@kunkodo/client"
import { cn } from "cn"
import type { AgentManagerStatus } from "../../HostConfig.ts"

export interface ConnectionStateProps {
  /** The page's own connection to the Agent Manager. */
  readonly connection: Connection
  /** The session list's feed. Shown only when it is not live. */
  readonly list: FeedStatus
  /** What the desktop app's main process says, when there is one. */
  readonly agentManager?: AgentManagerStatus | undefined
}

const connectionText = (connection: Connection): string => {
  switch (connection.status) {
    case "connecting":
      return "connecting"
    case "live":
      return "live"
    case "retrying":
      return "retrying"
    case "unproven":
      return `unproven (${connection.step})`
  }
}

const agentManagerText = (status: AgentManagerStatus): string => {
  switch (status.state) {
    case "checking":
      return "looking for it"
    case "starting":
      return "starting"
    case "restarting":
      return `replacing version ${status.from}`
    case "running":
      return `running, version ${status.version}`
    case "stopping":
      return "stopping"
    case "stopped":
      return "stopped"
    case "failed":
      return status.problem
  }
}

type Tone = "good" | "waiting" | "bad" | "off"

const toneOf = (connection: Connection, agentManager: AgentManagerStatus | undefined): Tone => {
  if (connection.status === "unproven" || agentManager?.state === "failed") return "bad"
  if (connection.status === "live") return "good"
  return "waiting"
}

const dot: Record<Tone, string> = {
  good: "bg-emerald-500",
  waiting: "bg-amber-500",
  bad: "bg-destructive",
  off: "bg-muted-foreground"
}

/**
 * Where the page is with the Agent Manager, in a line at the foot of the
 * sidebar: the connection (connecting, live, retrying, or unproven with the
 * step that failed), the session list when it is not live, and what the
 * desktop app's main process says of the Agent Manager. Once the engineer
 * has stopped the Agent Manager, only that.
 */
export function ConnectionState({ connection, list, agentManager }: ConnectionStateProps) {
  // The engineer stopped it: nothing is wrong, and the connection has nothing
  // to say (it fails to prove the token to nobody).
  if (agentManager?.state === "stopped")
    return (
      <div
        role="status"
        aria-label="Connection to the Agent Manager"
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot.off)} />
        <span>Agent Manager</span>
        <span data-testid="agent-manager" className="text-foreground">
          stopped
        </span>
      </div>
    )
  const tone = toneOf(connection, agentManager)
  return (
    <div
      role="status"
      aria-label="Connection to the Agent Manager"
      className="flex flex-col gap-0.5 text-xs text-muted-foreground"
    >
      <div className="flex items-center gap-1.5">
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", dot[tone])} />
        <span>Connection</span>
        <span data-testid="connection" className="text-foreground">
          {connectionText(connection)}
        </span>
        {list === "live" ? null : (
          <>
            <span aria-hidden>·</span>
            <span>sessions</span>
            <span data-testid="session-list" className="text-foreground">
              {list}
            </span>
          </>
        )}
      </div>
      {agentManager === undefined ? null : (
        <div className="flex gap-1.5 pl-3">
          <span className="shrink-0">Agent Manager</span>
          <span
            data-testid="agent-manager"
            className={cn(
              "min-w-0 break-words",
              agentManager.state === "failed" ? "text-destructive" : "text-foreground"
            )}
          >
            {agentManagerText(agentManager)}
          </span>
        </div>
      )}
    </div>
  )
}
