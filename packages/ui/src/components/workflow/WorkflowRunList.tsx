import { workstreamRuns, type WorkflowRunRow } from "@kunkodo/client"
import type { WorkstreamId } from "@kunkodo/protocol"
import { useId } from "react"
import { useWorkflowRuns } from "../../hooks/useWorkflows.ts"
import { RunLink } from "./WorkflowActions.tsx"
import { workflowState } from "./WorkflowSteps.tsx"

export function WorkflowRunList({
  runs,
  problem,
  emptyMessage = "No runs on this Agent Manager yet."
}: {
  readonly runs: readonly WorkflowRunRow[]
  readonly problem: string | undefined
  readonly emptyMessage?: string
}) {
  const id = useId()
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-sm font-semibold">
        Workflow runs
      </h2>
      {problem && (
        <p role="status" className="text-sm text-muted-foreground">
          {problem}
          {runs.length > 0 ? " Showing runs as last read." : ""}
        </p>
      )}
      {runs.length === 0 ? (
        problem === undefined && <p className="text-sm text-muted-foreground">{emptyMessage}</p>
      ) : (
        <ul className="flex flex-col divide-y rounded-md border">
          {runs.map((run) => (
            <li
              key={run.runId}
              className="flex flex-wrap items-baseline gap-x-2 gap-y-1 p-2 text-sm"
            >
              <RunLink runId={run.runId}>
                {run.workflowName} · Version {run.version}
              </RunLink>
              <span>{workflowState(run)}</span>
              <time
                className="text-xs text-muted-foreground"
                dateTime={new Date(run.createdAt).toISOString()}
              >
                {new Date(run.createdAt).toLocaleString(undefined, {
                  dateStyle: "medium",
                  timeStyle: "short"
                })}
              </time>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function WorkstreamWorkflowRuns({ workstreamId }: { readonly workstreamId: WorkstreamId }) {
  const { rows, problem } = useWorkflowRuns()
  return (
    <WorkflowRunList
      runs={workstreamRuns(workstreamId, rows)}
      problem={problem}
      emptyMessage="No runs for this workstream on this Agent Manager yet."
    />
  )
}
