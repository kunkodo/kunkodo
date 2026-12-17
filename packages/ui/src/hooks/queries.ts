import type { AgentKind } from "@kunkodo/protocol"
import { queryOptions } from "@tanstack/react-query"
import type { AppClient } from "../AppContext.tsx"

// One-off calls that are not live go through TanStack Query (repo-scaffolding
// 0022). Each key starts with the agent, so that one agent's data can be
// dropped alone.

/** Whether the agent's CLI is there, new enough and logged in. */
export const agentStatusQuery = (client: AppClient, agent: AgentKind) =>
  queryOptions({
    queryKey: ["agent", agent, "status"],
    queryFn: ({ signal }) => client.getAgentStatus({ agent }, signal),
    staleTime: 60_000
  })

/**
 * The agent's modes and models. Asking the agent takes a moment the first
 * time; the Agent Manager keeps a listing 5 minutes (client 0009), so this does too.
 */
export const agentOptionsQuery = (client: AppClient, agent: AgentKind) =>
  queryOptions({
    queryKey: ["agent", agent, "options"],
    queryFn: ({ signal }) => client.getAgentOptions({ agent }, signal),
    staleTime: 5 * 60_000
  })

/** The mode a new session of the agent gets when it names none. */
export const agentDefaultsQuery = (client: AppClient, agent: AgentKind) =>
  queryOptions({
    queryKey: ["agent", agent, "defaults"],
    queryFn: ({ signal }) => client.getAgentDefaults({ agent }, signal),
    staleTime: 60_000
  })
