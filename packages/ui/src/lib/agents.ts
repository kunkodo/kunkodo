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

/** How to log the agent's CLI in, from a terminal. */
const logIn: Record<KnownAgent, string> = {
  claude: "Run `claude` in a terminal and log in",
  codex: "Run `codex login` in a terminal"
}

/**
 * What is wrong, naming the agent, and what to do about it: install, update or
 * log in, then check again (the warnings' "Check again").
 */
export const describeProblem = (agent: AgentKind, problem: AgentProblem): string => {
  const name = agentName(agent)
  switch (problem.kind) {
    case "missing":
      return `${name} is not installed. Install version ${problem.requiredVersion} or later, then check again.`
    case "too-old":
      return `${name} ${problem.version} is too old. Update it to version ${problem.requiredVersion} or later, then check again.`
    case "logged-out":
      return `${name} is not logged in. ${
        Object.hasOwn(logIn, agent) ? logIn[agent as KnownAgent] : "Log it in"
      }, then check again.`
  }
}

/** Whether a status lets the agent start a session. */
export const agentReady = (status: AgentStatus): boolean => agentProblem(status) === undefined
