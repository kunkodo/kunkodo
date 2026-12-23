import { isUnderWay, runPointers, type WorkflowRunRow } from "@kunkodo/client"
import { Link, useParams } from "@tanstack/react-router"
import { useLiveQuery } from "@tanstack/react-db"
import { useRef } from "react"
import { useApp, useStore } from "../AppContext.tsx"
import { Button } from "../components/ui/button.tsx"
import {
  awaitingAction,
  useSendWorkflowAction,
  WorkflowActionLine
} from "../components/workflow/WorkflowActions.tsx"
import { RunTrigger, workflowState, WorkflowSteps } from "../components/workflow/WorkflowSteps.tsx"
import { linkClass } from "../components/workstream/WebLink.tsx"
import { useFocusFallback } from "../hooks/useFocusFallback.ts"
import { useWorkflowRuns, useWorkflowVersions } from "../hooks/useWorkflows.ts"
import { useEntryFeedStatus } from "../hooks/useWorkstreams.ts"
import { Page } from "./Page.tsx"

function RunDetail({
  run,
  problem
}: {
  readonly run: WorkflowRunRow
  readonly problem: string | undefined
}) {
  const { workflows, coordinator } = useApp().client
  const library = useWorkflowVersions()
  const version = library.rows.find(
    (row) => row.workflowId === run.workflowId && row.version === run.version
  )
  const definition = version?.body.type === "data" ? version.body.definition : undefined
  const { data: entries = [] } = useLiveQuery(() => coordinator.entries)
  const entryStatus = useEntryFeedStatus()
  const pointers = runPointers(run.runId, entries)
  const action = useStore(workflows.actions).find(
    (candidate) => candidate.type === "cancel" && candidate.input.runId === run.runId
  )
  const { send, problem: submitProblem } = useSendWorkflowAction()
  const stateSection = useRef<HTMLElement>(null)
  const focus = useFocusFallback(stateSection)
  return (
    <Page title={run.workflowName} description={`Run of version ${run.version}`}>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
        <Link to="/workflows" className={linkClass}>
          Workflows
        </Link>
        <Link
          to="/workstreams/$workstreamId"
          params={{ workstreamId: run.workstreamId }}
          className={linkClass}
        >
          Open workstream
        </Link>
      </div>
      <section
        ref={stateSection}
        tabIndex={-1}
        aria-labelledby="run-state"
        className="flex flex-col items-start gap-2 text-sm wrap-anywhere"
        onFocus={focus.onFocus}
        onBlur={focus.onBlur}
      >
        <h2 id="run-state" className="font-semibold">
          {workflowState(run)}
        </h2>
        {problem && <p role="status">{problem} Showing the run as last read.</p>}
        {isUnderWay(run) && run.currentStep !== null && (
          <p>Current step · {run.currentStep.stepId}</p>
        )}
        {run.reason && <p>{run.reason}</p>}
        {isUnderWay(run) && run.state !== "cancelling" && (
          <Button
            size="sm"
            variant="outline"
            focusableWhenDisabled
            disabled={problem !== undefined || (action !== undefined && awaitingAction(action))}
            onClick={() => send(() => workflows.cancelRun(run.runId))}
          >
            Cancel run
          </Button>
        )}
        {action && <WorkflowActionLine action={action} unavailable={problem} />}
        {submitProblem && <p role="alert">{submitProblem}</p>}
      </section>
      <section aria-labelledby="run-trigger" className="flex flex-col gap-2 text-sm">
        <h2 id="run-trigger" className="font-semibold">
          Trigger
        </h2>
        <RunTrigger run={run} />
      </section>
      <section aria-labelledby="run-steps" className="flex flex-col gap-2 text-sm">
        <h2 id="run-steps" className="font-semibold">
          Steps
        </h2>
        {definition === undefined && (
          <p role="status">
            {library.problem ?? "The saved definition for this version is unavailable."}
          </p>
        )}
        {entryStatus !== "live" && run.steps.some((step) => step.type === "write") && (
          <p role="status">
            Write entries may be missing while the Workstream Coordinator’s log catches up.
          </p>
        )}
        {definition === undefined && run.steps.length === 0 ? (
          <p>No steps have been recorded for this run.</p>
        ) : (
          <WorkflowSteps
            definition={definition}
            run={run}
            readings={run.steps}
            pointers={pointers}
          />
        )}
      </section>
    </Page>
  )
}

export function WorkflowRunPage() {
  const { runId } = useParams({ from: "/workflows/runs/$runId" })
  const { rows, problem } = useWorkflowRuns()
  const run = rows.find((row) => row.runId === runId)
  return run === undefined ? (
    <Page title="Workflow run">
      <p role="status" className="text-sm text-muted-foreground">
        {problem ?? "This Agent Manager has no record of this run."}
      </p>
      <Link to="/workflows" className={linkClass}>
        Workflows
      </Link>
    </Page>
  ) : (
    <RunDetail key={runId} run={run} problem={problem} />
  )
}
