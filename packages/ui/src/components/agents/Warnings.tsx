import type { AgentKind, AgentMode, AgentStatus } from "@kunkodo/protocol"
import { cn } from "cn"
import { RefreshCw, ShieldAlert, TriangleAlert } from "lucide-react"
import { agentName, agentProblem, describeProblem } from "../../lib/agents.ts"
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"

export interface AgentStatusWarningProps {
  readonly agent: AgentKind
  readonly status: AgentStatus
  readonly className?: string
  /** Asks for the status again, as after the engineer fixed it. */
  readonly onCheckAgain?: (() => void) | undefined
  readonly checking?: boolean | undefined
  /** Why no check can be made now, such as no connection. */
  readonly unavailable?: string | undefined
}

/**
 * Says that an agent cannot start sessions: its CLI is missing, too old or not
 * logged in (`GetAgentStatus`). Renders nothing for an agent that is ready.
 */
export function AgentStatusWarning({
  agent,
  status,
  className,
  onCheckAgain,
  checking = false,
  unavailable
}: AgentStatusWarningProps) {
  const problem = agentProblem(status)
  if (problem === undefined) return null
  return (
    <Alert className={cn("border-amber-500/40", className)}>
      <TriangleAlert className="text-amber-600 dark:text-amber-500" />
      <AlertTitle>{agentName(agent)} cannot start sessions</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-1.5">
        <span>{describeProblem(agent, problem)}</span>
        {onCheckAgain === undefined ? null : (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={checking || unavailable !== undefined}
            focusableWhenDisabled
            title={unavailable}
            onClick={onCheckAgain}
          >
            <RefreshCw aria-hidden />
            {checking ? "Checking…" : "Check again"}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  )
}

/**
 * A mode's name in a list of modes, marked when it loosens permissions
 * (client 0015): the mark shows before the mode is chosen, not only after.
 */
export function ModeOption({
  mode,
  standard = false
}: {
  readonly mode: AgentMode
  /** The agent's standard mode, which the others are compared with. */
  readonly standard?: boolean
}) {
  return (
    // Wraps rather than cuts the mark: a list is as narrow as its select.
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 whitespace-normal">
      <span>
        {mode.name}
        {standard ? " (standard)" : ""}
      </span>
      {mode.loosens ? (
        <span className="flex shrink-0 items-center gap-0.5 text-xs text-amber-700 dark:text-amber-500">
          <ShieldAlert aria-hidden className="size-3" />
          loosens permissions
        </span>
      ) : null}
    </span>
  )
}

/** The same mark, for a native `<option>`, which holds text only. */
export const modeOptionText = (mode: AgentMode): string =>
  mode.loosens ? `${mode.name} (loosens permissions)` : mode.name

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
