import type { AgentKind, AgentMode, AgentStatus } from "@kunkodo/protocol"
import { cn } from "cn"
import { ShieldAlert, TriangleAlert } from "lucide-react"
import { agentName, agentProblem, describeProblem } from "../../lib/agents.ts"
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx"

export interface AgentStatusWarningProps {
  readonly agent: AgentKind
  readonly status: AgentStatus
  readonly className?: string
}

/**
 * Says that an agent cannot start sessions: its CLI is missing, too old or not
 * logged in (`GetAgentStatus`). Renders nothing for an agent that is ready.
 */
export function AgentStatusWarning({ agent, status, className }: AgentStatusWarningProps) {
  const problem = agentProblem(status)
  if (problem === undefined) return null
  return (
    <Alert className={cn("border-amber-500/40", className)}>
      <TriangleAlert className="text-amber-600 dark:text-amber-500" />
      <AlertTitle>{agentName(agent)} cannot start sessions</AlertTitle>
      <AlertDescription>{describeProblem(agent, problem)}</AlertDescription>
    </Alert>
  )
}

export interface LoosensWarningProps {
  readonly agent: AgentKind
  readonly mode: AgentMode
  readonly className?: string
}

/**
 * The warning before a mode that loosens permissions is chosen (client 0009):
 * in it, the agent does without asking something it asks about in its
 * standard mode. Renders nothing for any other mode.
 */
export function LoosensWarning({ agent, mode, className }: LoosensWarningProps) {
  if (!mode.loosens) return null
  return (
    <Alert className={cn("border-amber-500/40", className)}>
      <ShieldAlert className="text-amber-600 dark:text-amber-500" />
      <AlertTitle>{mode.name} loosens permissions</AlertTitle>
      <AlertDescription>
        In this mode {agentName(agent)} does, without asking you, some things it asks about in its
        standard mode.
      </AlertDescription>
    </Alert>
  )
}
