import type { FeedStatus } from "@kunkodo/client"
import { useLiveQuery } from "@tanstack/react-db"
import { useApp, useStore } from "../AppContext.tsx"
import { useConnectionProblem } from "./useConnection.ts"
import { useCoordinatorProblem } from "./useWorkstreams.ts"

function readingProblem(status: FeedStatus, service: string, subject: string) {
  if (status === "live") return undefined
  if (status === "failed" || status === "missing")
    return `${subject} are unavailable from ${service}.`
  return `Waiting for ${service} to finish loading ${subject.toLowerCase()}…`
}

export function useWorkflowVersions() {
  const { coordinator } = useApp().client
  const { data } = useLiveQuery(() => coordinator.workflowVersions)
  const { status } = useStore(coordinator.workflowVersionState)
  const problem = useCoordinatorProblem()
  return {
    rows: data ?? [],
    status,
    problem: problem ?? readingProblem(status, "the Workstream Coordinator", "Workflow versions")
  }
}

export function useWorkflowRuns() {
  const { workflows } = useApp().client
  const { data } = useLiveQuery(() => workflows.runs)
  const { status } = useStore(workflows.runState)
  const problem = useConnectionProblem()
  return {
    rows: data ?? [],
    problem: problem?.title ?? readingProblem(status, "this Agent Manager", "Workflow runs")
  }
}
