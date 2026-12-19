import type { Store } from "@kunkodo/client"
import { useApp, useStore } from "../AppContext.tsx"
import type { AgentManagerStatus } from "../HostConfig.ts"
import { type ConnectionProblem, connectionProblem, notConnected } from "../lib/connection.ts"

const noStatus: Store<AgentManagerStatus | undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {}
}

/** What the desktop app's main process says of the Agent Manager, if this is the desktop app. */
export const useAgentManagerStatus = (): AgentManagerStatus | undefined =>
  useStore(useApp().config.desktop?.agentManager ?? noStatus)

/** What is wrong with the connection to the Agent Manager, or `undefined` while it is live. */
export const useConnectionProblem = (): ConnectionProblem | undefined => {
  const connection = useStore(useApp().client.connection)
  return connectionProblem(connection, useAgentManagerStatus())
}

/**
 * Why an action that needs the Agent Manager cannot be taken now, or
 * `undefined` while the page is connected. Drafts stay editable meanwhile.
 */
export const useNotConnected = (): string | undefined =>
  useStore(useApp().client.connection).status === "live" ? undefined : notConnected
