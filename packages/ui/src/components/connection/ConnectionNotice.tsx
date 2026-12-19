import type { Connection } from "@kunkodo/client"
import { cn } from "cn"
import { PlugZap } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { describeError } from "../../lib/errors.ts"
import type { ConnectionProblem, Service } from "../../lib/connection.ts"
import { Button } from "../ui/button.tsx"

/** The notice's id: an action that waits for the connection points at it (`aria-describedby`). */
export const connectionNoticeId = "connection-notice"

/** The Workstream Coordinator's notice's id. */
export const coordinatorNoticeId = "coordinator-notice"

export interface ConnectionNoticeProps {
  readonly problem: ConnectionProblem | undefined
  /** Which service it is about: the Agent Manager unless it says otherwise. */
  readonly service?: Service | undefined
  /** Starts the service; absent where the host cannot (outside the desktop app). */
  readonly onStart?: (() => Promise<void>) | undefined
  /** Tries to connect now; resolves with how that attempt went. */
  readonly onRetry?: (() => Promise<Connection>) | undefined
}

type Action = NonNullable<ConnectionProblem["action"]>

const services: Record<
  Service,
  { readonly id: string; readonly name: string; readonly start: string }
> = {
  agentManager: { id: connectionNoticeId, name: "Agent Manager", start: "Start Agent Manager" },
  coordinator: {
    id: coordinatorNoticeId,
    name: "Workstream Coordinator",
    start: "Start Coordinator"
  }
}

/**
 * A line at the top of the main area while the page is not connected to a
 * local service, the Agent Manager or the Workstream Coordinator: what is
 * wrong, in plain words, and what to do, with a button where the host can do
 * it: Start when the service is not running (the desktop app), Retry when the
 * connection dropped. A button stays, pending,
 * until what it asked for has ended, so the keyboard stays on it; how that
 * went shows here, and is announced. The notice itself is not a live region:
 * the sidebar's line (ConnectionState) announces the state. Every page that
 * waits for the Agent Manager says why under this notice.
 */
export function ConnectionNotice({
  problem,
  service = "agentManager",
  onStart,
  onRetry
}: ConnectionNoticeProps) {
  const { id, name, start } = services[service]
  const labels: Record<Action, { readonly idle: string; readonly pending: string }> = {
    start: { idle: start, pending: "Starting…" },
    retry: { idle: "Retry now", pending: "Retrying…" }
  }
  const [pending, setPending] = useState<Action>()
  const [outcome, setOutcome] = useState<string>()
  const notice = useRef<HTMLDivElement>(null)
  const focused = useRef(false)
  const run = { start: onStart, retry: onRetry } as const
  // The action the problem offers, or the one still under way: the button
  // stays while its request runs, whatever the status says meanwhile.
  const action = pending ?? problem?.action
  const offered = action === undefined ? undefined : run[action]
  const shown = problem !== undefined

  // How an action went is about the problem it was offered for: a new
  // problem clears it.
  const about = problem === undefined ? undefined : `${problem.title}\n${problem.detail ?? ""}`
  const [outcomeAbout, setOutcomeAbout] = useState(about)
  if (outcomeAbout !== about) {
    setOutcomeAbout(about)
    setOutcome(undefined)
  }

  const buttonShown = shown && action !== undefined && offered !== undefined
  // The button went while the keyboard was on it: to the notice, or, once
  // connected and the notice gone, to the page's heading.
  useEffect(() => {
    if (buttonShown || !focused.current) return
    focused.current = false
    if (shown) notice.current?.focus()
    else document.querySelector<HTMLElement>("main h1")?.focus()
  }, [buttonShown, shown])

  if (problem === undefined) return null

  const act = async (which: Action) => {
    if (pending !== undefined) return
    setPending(which)
    setOutcome(undefined)
    try {
      if (which === "start") await onStart?.()
      else {
        const after = await onRetry?.()
        if (after !== undefined && after.status !== "live")
          setOutcome("Tried again: still no connection. Kunkodo keeps trying.")
      }
    } catch (error) {
      setOutcome(
        which === "start"
          ? `The ${name} could not be started: ${describeError(error)}`
          : `Could not try again: ${describeError(error)}`
      )
    } finally {
      setPending(undefined)
    }
  }

  return (
    <div
      ref={notice}
      id={id}
      tabIndex={-1}
      className={cn(
        "flex shrink-0 gap-2 border-b px-4 py-2 text-sm outline-none",
        problem.bad ? "bg-amber-50 dark:bg-amber-950/40" : "bg-muted/50"
      )}
    >
      <PlugZap
        aria-hidden
        className={cn(
          "mt-0.5 size-4 shrink-0",
          problem.bad ? "text-amber-700 dark:text-amber-500" : "text-muted-foreground"
        )}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="font-medium">{problem.title}</p>
        {problem.detail === undefined ? null : (
          <p className="text-xs wrap-anywhere text-muted-foreground">{problem.detail}</p>
        )}
        {/*
          How an action went: the one live region here, there from the start
          (and never hidden, even empty) so that what it gets is announced.
          Empty, it takes no room.
        */}
        <p role="status" className="text-xs wrap-anywhere text-destructive empty:-mt-0.5">
          {outcome}
        </p>
      </div>
      {action === undefined || offered === undefined ? null : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="self-start"
          disabled={pending !== undefined}
          focusableWhenDisabled
          onFocus={() => {
            focused.current = true
          }}
          onBlur={() => {
            focused.current = false
          }}
          onClick={() => void act(action)}
        >
          {pending === action ? labels[action].pending : labels[action].idle}
        </Button>
      )}
    </div>
  )
}
