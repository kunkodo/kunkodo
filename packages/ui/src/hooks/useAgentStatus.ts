import type { AgentStatus } from "@kunkodo/protocol"
import type { QueryClient } from "@tanstack/react-query"
import { useEffect } from "react"
import { agentReady, agents } from "../lib/agents.ts"

const statusKey = (agent: string) => ["agent", agent, "status"] as const

/**
 * Asks again, joining a check under way rather than starting another: each
 * check of Codex starts its app-server, and focus events come in bursts.
 */
const recheck = (queryClient: QueryClient, agent: string) =>
  queryClient.refetchQueries({ queryKey: statusKey(agent) }, { cancelRefetch: false })

/** Asks again for each agent's status, now, whether or not it is stale ("Check again"). */
export const recheckAgents = (queryClient: QueryClient): Promise<unknown> =>
  Promise.all(agents.map((agent) => recheck(queryClient, agent)))

/**
 * Asks again for the status of each agent that could not start sessions, or
 * could not be checked: the engineer may have just installed it or logged in.
 * A ready agent's status is left to go stale as usual, since checking Codex
 * starts its app-server. The Agent Manager keeps no status that says an agent
 * cannot start, so this asks the agent itself.
 */
export const recheckUnready = (queryClient: QueryClient): void => {
  for (const agent of agents) {
    const state = queryClient.getQueryState<AgentStatus>(statusKey(agent))
    if (state === undefined) continue
    const unready =
      state.status === "error" || (state.data !== undefined && !agentReady(state.data))
    if (unready) void recheck(queryClient, agent)
  }
}

/**
 * Checks the agents that could not start again each time the window comes
 * back into focus: the engineer was likely in a terminal fixing one. Focus,
 * not visibility: switching apps leaves the page visible.
 */
export const useRecheckOnFocus = (queryClient: QueryClient) => {
  useEffect(() => {
    const onFocus = () => recheckUnready(queryClient)
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [queryClient])
}
