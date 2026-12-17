import type { Connection, FeedStatus } from "@kunkodo/client"
import type { AgentManagerStatus } from "../../HostConfig.ts"

export interface ConnectionStateProps {
  /** The page's own connection to the Agent Manager. */
  readonly connection: Connection
  /** The session list's feed. */
  readonly list: FeedStatus
  /** How many sessions the list holds. */
  readonly sessions: number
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

/**
 * Where the page is with the Agent Manager: enough to see that it connects,
 * proves the token and reads the session list. The real UI comes in step 7.
 */
export function ConnectionState({
  connection,
  list,
  sessions,
  agentManager
}: ConnectionStateProps) {
  return (
    <main className="mx-auto flex max-w-xl flex-col gap-4 p-8 text-sm">
      <h1 className="text-lg font-semibold">Kunkodo</h1>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
        {agentManager === undefined ? null : (
          <>
            <dt className="text-muted-foreground">Agent Manager</dt>
            <dd data-testid="agent-manager">{agentManagerText(agentManager)}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Connection</dt>
        <dd data-testid="connection">{connectionText(connection)}</dd>
        <dt className="text-muted-foreground">Session list</dt>
        <dd data-testid="session-list">{list}</dd>
        <dt className="text-muted-foreground">Sessions</dt>
        <dd data-testid="sessions">{sessions}</dd>
      </dl>
    </main>
  )
}
