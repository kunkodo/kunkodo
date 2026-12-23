import type { WorkflowActionState, WorkflowRunRow } from "@kunkodo/client"
import { Link } from "@tanstack/react-router"
import { useState } from "react"
import { useApp } from "../../AppContext.tsx"
import { isTagged } from "../../lib/errors.ts"
import { Button } from "../ui/button.tsx"
import { linkClass } from "../workstream/WebLink.tsx"

export function RunLink({
  runId,
  children
}: {
  readonly runId: string
  readonly children: React.ReactNode
}) {
  return (
    <Link className={`${linkClass} wrap-anywhere`} to="/workflows/runs/$runId" params={{ runId }}>
      {children}
    </Link>
  )
}

export const awaitingAction = (action: WorkflowActionState) =>
  action.status === "sending" || action.status === "sent-but-unconfirmed"

export function actionName(action: WorkflowActionState) {
  switch (action.type) {
    case "enable":
      return `Enable version ${action.input.version}`
    case "disable":
      return "Disable workflow"
    case "choose-version":
      return `${action.input.accept ? "Accept" : "Decline"} version ${action.input.version}`
    case "start":
      return "Start run"
    case "cancel":
      return "Cancel run"
  }
}

/** A request can lose its feed in the interval between a render and a click. */
export function useSendWorkflowAction() {
  const [problem, setProblem] = useState<string>()
  return {
    problem,
    send(action: () => Promise<unknown>) {
      setProblem(undefined)
      void action().catch(() =>
        setProblem("The request could not be sent. Wait for the workflow record to catch up.")
      )
    }
  }
}

export function WorkflowActionLine({
  action,
  unavailable,
  runs = []
}: {
  readonly action: WorkflowActionState
  readonly unavailable?: string | undefined
  readonly runs?: readonly WorkflowRunRow[]
}) {
  const { workflows } = useApp().client
  const { send, problem } = useSendWorkflowAction()
  const { status, key } = action
  const name = actionName(action)
  const run =
    action.type === "start" && status === "confirmed"
      ? (action.receipt?.run ??
        runs.find(({ trigger }) => trigger.type === "manual" && trigger.key === key))
      : undefined
  const reason =
    status === "failed" && isTagged(action.cause) && action.cause._tag === "WorkflowRequestError"
      ? String(action.cause["message"])
      : "The Agent Manager could not complete the request."
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      <p className="wrap-anywhere" role={status === "failed" ? "alert" : "status"}>
        <span className="font-medium">{name}</span>
        {" · "}
        {status === "sending"
          ? "Waiting for confirmation…"
          : status === "confirmed"
            ? "Confirmed."
            : status === "sent-but-unconfirmed"
              ? "Sent. The Agent Manager hasn’t confirmed what happened."
              : reason}
      </p>
      {run && <RunLink runId={run.runId}>Open run</RunLink>}
      {(status === "sent-but-unconfirmed" || status === "failed") && (
        <Button
          size="xs"
          variant="outline"
          disabled={unavailable !== undefined}
          onClick={() => send(() => workflows.retry(key))}
        >
          Retry
        </Button>
      )}
      {status !== "sending" && (
        <Button size="xs" variant="ghost" onClick={() => workflows.dismiss(key)}>
          Dismiss
        </Button>
      )}
      {problem && <p role="alert">{problem}</p>}
    </div>
  )
}
