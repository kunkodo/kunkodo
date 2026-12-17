import { type AgentKind, type AgentStatus, atLeast } from "@kunkodo/protocol"

/** The agents that this client offers, in the order it shows them. */
export const agents = ["claude", "codex"] as const satisfies ReadonlyArray<AgentKind>
export type KnownAgent = (typeof agents)[number]

const names: Record<KnownAgent, string> = { claude: "Claude", codex: "Codex" }

/** What the engineer calls an agent. One the client does not know keeps its id. */
export const agentName = (agent: AgentKind): string =>
  Object.hasOwn(names, agent) ? names[agent as KnownAgent] : agent

/** Why an agent cannot start a session, as `GetAgentStatus` tells it. */
export type AgentProblem =
  | { readonly kind: "missing"; readonly requiredVersion: string }
  | { readonly kind: "too-old"; readonly version: string; readonly requiredVersion: string }
  | { readonly kind: "logged-out" }

/** The problem in a status, if there is one: missing, too old, or not logged in. */
export const agentProblem = (status: AgentStatus): AgentProblem | undefined => {
  if (!status.found) return { kind: "missing", requiredVersion: status.requiredVersion }
  if (!atLeast(status.version, status.requiredVersion))
    return {
      kind: "too-old",
      version: status.version,
      requiredVersion: status.requiredVersion
    }
  if (!status.loggedIn) return { kind: "logged-out" }
  return undefined
}

/** One sentence for a problem, naming the agent. */
export const describeProblem = (agent: AgentKind, problem: AgentProblem): string => {
  const name = agentName(agent)
  switch (problem.kind) {
    case "missing":
      return `${name} is not installed. Version ${problem.requiredVersion} or later is needed.`
    case "too-old":
      return `${name} ${problem.version} is too old. Version ${problem.requiredVersion} or later is needed.`
    case "logged-out":
      return `${name} is not logged in.`
  }
}
