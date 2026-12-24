import {
  offeredVersion,
  withPendingEnablement,
  workflowLibrary,
  workflowRuns,
  type EnablementRow,
  type FeedStatus,
  type LibraryWorkflow,
  type WorkflowActionState,
  type WorkflowRunRow,
  type WorkflowVersionRow
} from "@kunkodo/client"
import { useLiveQuery } from "@tanstack/react-db"
import { useId, useRef, useState, type FormEvent } from "react"
import { useApp, useStore } from "../AppContext.tsx"
import { AuthorName } from "../components/team/AuthorName.tsx"
import { Button } from "../components/ui/button.tsx"
import {
  awaitingAction,
  useSendWorkflowAction,
  WorkflowActionLine
} from "../components/workflow/WorkflowActions.tsx"
import { WorkflowRunList } from "../components/workflow/WorkflowRunList.tsx"
import { canEnable, WorkflowDefinitionView } from "../components/workflow/WorkflowSteps.tsx"
import { useFocusFallback } from "../hooks/useFocusFallback.ts"
import { useNotConnected } from "../hooks/useConnection.ts"
import { useProjects } from "../hooks/useLists.ts"
import { useWorkflowRuns, useWorkflowVersions } from "../hooks/useWorkflows.ts"
import { useWorkstreams } from "../hooks/useWorkstreams.ts"
import { shortId } from "../lib/links.ts"
import { Page } from "./Page.tsx"

const selectClass =
  "min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"

function VersionDefinition({ version }: { readonly version: WorkflowVersionRow }) {
  return (
    <>
      {version.member && (
        <p className="text-sm text-muted-foreground">
          Written by {version.author.name} for{" "}
          <AuthorName
            author={{ type: "person", name: version.member.name, memberId: version.member.id }}
          />
          .
        </p>
      )}
      {version.session.unvouchedEvent && (
        <p className="rounded-md border p-2 text-sm">
          The author’s turn received an event from someone the provider doesn’t vouch for. Review
          the definition before enabling it.
        </p>
      )}
      {version.body.type === "data" ? (
        <WorkflowDefinitionView definition={version.body.definition} />
      ) : (
        <p className="text-sm">
          {version.body.raw.type === "data"
            ? "Definition unavailable (it has settings this version of Kunkodo doesn’t know)."
            : `Definition unavailable (${version.body.raw.type}).`}
        </p>
      )}
    </>
  )
}

function hasWriteSteps(version: WorkflowVersionRow) {
  return (
    version.body.type === "data" &&
    version.body.definition.steps.some((step) => step.type === "write")
  )
}

function EnableForm({
  version,
  workflowName,
  rows,
  actions,
  blocked
}: {
  readonly version: WorkflowVersionRow
  readonly workflowName: string
  readonly rows: readonly EnablementRow[]
  readonly actions: readonly WorkflowActionState[]
  readonly blocked: string | undefined
}) {
  const { workflows } = useApp().client
  const { workstreams, ready: workstreamsReady } = useWorkstreams()
  const { projects, ready: projectsReady } = useProjects()
  const [streamChoice, setStreamChoice] = useState("")
  const [projectChoice, setProjectChoice] = useState("")
  const { send, problem } = useSendWorkflowAction()
  const streams = workstreams.filter(
    ({ id }) => !rows.some((row) => row.workstreamId === id && row.enabled)
  )
  const activeProjects = projects.filter(({ removedAt }) => removedAt === undefined)
  const stream = streams.find(({ id }) => id === streamChoice)
  const project = activeProjects.find(({ id }) => id === projectChoice)
  const available = version.body.type === "data" && canEnable(version.body.definition)
  const savedName =
    version.body.type === "data" ? version.body.definition.name : version.workflow.name
  const versionLabel = `${workflowName} version ${version.version}${savedName === workflowName ? "" : ` (saved as “${savedName}”)`}`
  const pending = actions.some(
    (action) =>
      action.type === "enable" && action.input.workstreamId === stream?.id && awaitingAction(action)
  )
  const reason = !available
    ? "This version uses features Kunkodo can’t show. Update Kunkodo to enable it."
    : !workstreamsReady || !projectsReady
      ? "Waiting for workstreams and projects…"
      : streams.length === 0
        ? "There are no workstreams available for this workflow."
        : activeProjects.length === 0
          ? "Register a project on this Agent Manager before enabling a workflow."
          : undefined

  function submit(event: FormEvent) {
    event.preventDefault()
    if (blocked !== undefined || reason !== undefined || pending || !stream || !project) return
    send(() =>
      workflows.enable({
        workflowId: version.workflowId,
        version: version.version,
        workstreamId: stream.id,
        projectId: project.id
      })
    )
  }

  return (
    <form onSubmit={submit} className="flex flex-col items-start gap-2 wrap-anywhere">
      {hasWriteSteps(version) && (
        <p className="text-sm">
          Enabling {versionLabel} lets it act as you with the write token for each host on this
          Agent Manager and make the outside writes listed above.
        </p>
      )}
      <div className="grid w-full gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          Workstream
          <select
            className={selectClass}
            value={stream?.id ?? ""}
            onChange={(event) => setStreamChoice(event.target.value)}
          >
            <option value="">Choose a workstream</option>
            {streams.map(({ id, title }) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Project
          <select
            className={selectClass}
            value={project?.id ?? ""}
            onChange={(event) => setProjectChoice(event.target.value)}
          >
            <option value="">Choose a project</option>
            {activeProjects.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Button
        size="sm"
        type="submit"
        className="h-auto min-h-8 max-w-full py-1 text-left whitespace-normal"
        disabled={blocked !== undefined || reason !== undefined || !stream || !project || pending}
      >
        Enable {versionLabel}
      </Button>
      {reason && <p className="text-sm text-muted-foreground">{reason}</p>}
      {problem && <p role="alert">{problem}</p>}
    </form>
  )
}

function EnabledWorkflow({
  row,
  versions,
  actions,
  runs,
  blocked,
  runProblem,
  libraryProblem,
  offer
}: {
  readonly row: EnablementRow
  readonly versions: readonly WorkflowVersionRow[]
  readonly actions: readonly WorkflowActionState[]
  readonly runs: readonly WorkflowRunRow[]
  readonly blocked: string | undefined
  readonly runProblem: string | undefined
  readonly libraryProblem: string | undefined
  readonly offer: WorkflowVersionRow | undefined
}) {
  const { workflows } = useApp().client
  const { send, problem } = useSendWorkflowAction()
  const { workstreams } = useWorkstreams()
  const { projects } = useProjects()
  const workstream = workstreams.find(({ id }) => id === row.workstreamId)
  const project = projects.find(({ id }) => id === row.projectId)
  const shown = withPendingEnablement(row, actions)
  const syncingProblem =
    row.syncError === undefined ? undefined : `This workflow isn’t running. ${row.syncError}`
  const busy = actions.some((action) => action.type !== "start" && awaitingAction(action))
  const starting = actions.some((action) => action.type === "start" && awaitingAction(action))
  const version = versions.find((candidate) => candidate.version === row.version)
  const manual = version?.body.type === "data" && version.body.definition.trigger.type === "manual"
  const available =
    offer !== undefined && offer.body.type === "data" && canEnable(offer.body.definition)
  return (
    <li data-row className="flex flex-col gap-2 rounded-md border p-3 text-sm wrap-anywhere">
      <p className="font-medium">
        {workstream?.title ?? `Workstream ${shortId(row.workstreamId)}`} ·{" "}
        {project?.name ?? `Project ${shortId(row.projectId)}`}
      </p>
      <p>
        Version {shown.version} ·{" "}
        {shown.enabled ? (syncingProblem ? "Subscription refused" : "Enabled") : "Disabled"}
      </p>
      {syncingProblem !== undefined ? (
        <p role="status">{syncingProblem}</p>
      ) : (
        row.syncing && (
          <p role="status">Waiting for the Workstream Coordinator to confirm the subscription…</p>
        )
      )}
      {row.enabled && (
        <div className="flex flex-wrap gap-2">
          {manual && (
            <Button
              size="xs"
              focusableWhenDisabled
              disabled={
                busy ||
                starting ||
                row.syncing ||
                syncingProblem !== undefined ||
                runProblem !== undefined ||
                blocked !== undefined
              }
              onClick={() => send(() => workflows.startRun(row.id))}
            >
              Start run
            </Button>
          )}
          <Button
            size="xs"
            variant="outline"
            focusableWhenDisabled
            disabled={busy || starting || blocked !== undefined}
            onClick={() => send(() => workflows.disable(row.id))}
          >
            Disable
          </Button>
        </div>
      )}
      {offer && (
        <details key={offer.version} className="rounded-md border p-2">
          <summary className="cursor-pointer font-medium">Review version {offer.version}</summary>
          <div className="flex flex-col gap-2 pt-2">
            <VersionDefinition version={offer} />
            {hasWriteSteps(offer) && (
              <p>
                Accepting {offer.workflow.name} version {offer.version} lets it act as you with the
                write token for each host on this Agent Manager and make the outside writes listed
                above.
              </p>
            )}
            {!available && <p>Update Kunkodo to accept this version.</p>}
            <div className="flex flex-wrap gap-2">
              {[true, false].map((accept) => (
                <Button
                  key={String(accept)}
                  size="xs"
                  variant={accept ? "default" : "outline"}
                  className="h-auto min-h-6 max-w-full py-1 text-left whitespace-normal"
                  focusableWhenDisabled={busy && syncingProblem === undefined}
                  disabled={
                    busy ||
                    starting ||
                    row.syncing ||
                    syncingProblem !== undefined ||
                    blocked !== undefined ||
                    (accept && !available)
                  }
                  onClick={() =>
                    send(() =>
                      workflows.chooseVersion({
                        enablementId: row.id,
                        version: offer.version,
                        expectedVersion: row.version,
                        accept
                      })
                    )
                  }
                >
                  {accept ? `Accept ${offer.workflow.name}` : "Decline"} version {offer.version}
                </Button>
              ))}
            </div>
          </div>
        </details>
      )}
      {actions.map((action) => (
        <WorkflowActionLine
          key={action.key}
          action={action}
          unavailable={
            action.type === "start"
              ? (runProblem ?? syncingProblem)
              : action.type === "choose-version"
                ? (blocked ?? libraryProblem ?? syncingProblem)
                : blocked
          }
          runs={runs}
        />
      ))}
      {problem && <p role="alert">{problem}</p>}
    </li>
  )
}

function WorkflowDetails({
  versions,
  choice,
  onChoose,
  rows,
  actions,
  runs,
  libraryStatus,
  enablementStatus,
  blocked,
  libraryProblem,
  runProblem
}: {
  readonly versions: readonly WorkflowVersionRow[]
  /** The version under review, which the page keeps. */
  readonly choice: number
  readonly onChoose: (version: number) => void
  readonly rows: readonly EnablementRow[]
  readonly actions: readonly WorkflowActionState[]
  readonly runs: readonly WorkflowRunRow[]
  readonly libraryStatus: ReturnType<typeof useWorkflowVersions>["status"]
  readonly libraryProblem: string | undefined
  readonly enablementStatus: FeedStatus
  readonly blocked: string | undefined
  readonly runProblem: string | undefined
}) {
  const version = versions.find((row) => row.version === choice) ?? versions[0]!
  const id = useId()
  const enablementsSection = useRef<HTMLElement>(null)
  const focus = useFocusFallback(enablementsSection)
  const visibleRows = rows.filter(
    (row) =>
      row.enabled ||
      actions.some(
        (action) => "enablementId" in action.input && action.input.enablementId === row.id
      )
  )
  return (
    <>
      <section
        ref={enablementsSection}
        tabIndex={-1}
        aria-labelledby={`${id}-enabled`}
        className="flex flex-col gap-2"
        onFocus={focus.onFocus}
        onBlur={focus.onBlur}
      >
        <h2 id={`${id}-enabled`} className="text-sm font-semibold">
          Enabled on this Agent Manager
        </h2>
        {blocked && (
          <p role="status" className="text-sm text-muted-foreground">
            {blocked}
          </p>
        )}
        {visibleRows.length === 0 && blocked === undefined && (
          <p className="text-sm text-muted-foreground">
            No workstreams currently have this workflow enabled.
          </p>
        )}
        {visibleRows.length > 0 && (
          <ul data-rows="enablements" className="flex flex-col gap-2">
            {visibleRows.map((row) => (
              <EnabledWorkflow
                key={row.id}
                row={row}
                versions={versions}
                runs={runs}
                blocked={blocked}
                libraryProblem={libraryProblem}
                runProblem={runProblem}
                offer={offeredVersion(row, versions, {
                  library: libraryStatus,
                  enablements: enablementStatus
                })}
                actions={actions.filter(
                  (action) => "enablementId" in action.input && action.input.enablementId === row.id
                )}
              />
            ))}
          </ul>
        )}
        <div data-rows="enable-requests" className="contents">
          {actions
            .filter((action) => action.type === "enable")
            .map((action) => (
              <div data-row key={action.key} className="rounded-md border p-2">
                <EnableFeedback action={action} unavailable={blocked ?? libraryProblem} />
              </div>
            ))}
        </div>
      </section>
      <section aria-labelledby={`${id}-version`} className="flex flex-col gap-3">
        <h2 id={`${id}-version`} className="text-sm font-semibold">
          Version details
        </h2>
        <label className="flex w-fit flex-col gap-1 text-sm">
          Version
          <select
            className={selectClass}
            value={version.version}
            onChange={(event) => onChoose(Number(event.target.value))}
          >
            {versions.map(({ version: number }) => (
              <option key={number} value={number}>
                Version {number}
              </option>
            ))}
          </select>
        </label>
        <VersionDefinition version={version} />
        <EnableForm
          version={version}
          workflowName={versions[0]!.workflow.name}
          rows={rows}
          actions={actions}
          blocked={blocked ?? libraryProblem}
        />
      </section>
      <WorkflowRunList
        runs={runs}
        problem={runProblem}
        emptyMessage="No runs for this workflow on this Agent Manager yet."
      />
    </>
  )
}

function EnableFeedback({
  action,
  unavailable
}: {
  readonly action: Extract<WorkflowActionState, { type: "enable" }>
  readonly unavailable: string | undefined
}) {
  const { workstreams } = useWorkstreams()
  const { projects } = useProjects()
  const { workstreamId, projectId } = action.input
  return (
    <>
      <p className="text-sm text-muted-foreground">
        {workstreams.find(({ id }) => id === workstreamId)?.title ?? shortId(workstreamId)} ·{" "}
        {projects.find(({ id }) => id === projectId)?.name ?? shortId(projectId)}
      </p>
      <WorkflowActionLine action={action} unavailable={unavailable} />
    </>
  )
}

export function WorkflowsPage() {
  const { workflows } = useApp().client
  const library = useWorkflowVersions()
  const runs = useWorkflowRuns()
  const unavailable = useNotConnected()
  const { data: rows = [] } = useLiveQuery(() => workflows.enablements)
  const { status } = useStore(workflows.enablementState)
  const actions = useStore(workflows.actions)
  const list: readonly LibraryWorkflow[] = workflowLibrary(library.rows)
  const [choice, setChoice] = useState("")
  const selected = choice === "" ? list[0] : list.find(({ workflow }) => workflow.id === choice)
  const workflowId = selected?.workflow.id
  const selectionMissing = choice !== "" && workflowId === undefined
  // Preserve the engineer's choice through library changes, including a reset
  // that temporarily omits the selected workflow.
  if (choice === "" && workflowId !== undefined) setChoice(workflowId)
  // The version under review of each workflow, the latest when it was first
  // shown: kept here, since the details go while their workflow is away.
  const [reviewing, setReviewing] = useState<ReadonlyMap<string, number>>(new Map())
  const review = (id: string, version: number) =>
    setReviewing((before) => new Map(before).set(id, version))
  const latest = selected?.versions[0]?.version
  if (workflowId !== undefined && latest !== undefined && !reviewing.has(workflowId))
    review(workflowId, latest)
  const enablementProblem =
    unavailable ??
    (status === "live"
      ? undefined
      : status === "failed" || status === "missing"
        ? "Workflow enablements are unavailable from this Agent Manager."
        : "Loading workflow enablements…")

  return (
    <Page
      title="Workflows"
      description="Agents can save versions. Only you can enable them. A saved version runs nothing until you enable it."
    >
      {library.problem && (
        <p role="status" className="text-sm text-muted-foreground">
          {library.problem}
          {list.length > 0 ? " Showing the library as last read." : ""}
        </p>
      )}
      {selectionMissing && (
        <p role="status" className="text-sm text-muted-foreground">
          The selected workflow is no longer in the library.
        </p>
      )}
      {list.length > 0 && (
        <label className="flex flex-col gap-1 text-sm">
          Workflow
          <select
            className={selectClass}
            value={workflowId ?? ""}
            onChange={(event) => setChoice(event.target.value)}
          >
            {selectionMissing && (
              <option value="" disabled>
                Choose a workflow
              </option>
            )}
            {list.map(({ workflow }) => (
              <option key={workflow.id} value={workflow.id}>
                {workflow.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {selected === undefined || workflowId === undefined ? (
        <>
          {!selectionMissing && library.problem === undefined && (
            <p className="text-sm text-muted-foreground">
              No workflows have been saved. Ask an agent to save a workflow in a session.
            </p>
          )}
          {(runs.rows.length > 0 || runs.problem !== undefined) && (
            <WorkflowRunList runs={runs.rows} problem={runs.problem} />
          )}
        </>
      ) : (
        <WorkflowDetails
          key={workflowId}
          versions={selected.versions}
          choice={reviewing.get(workflowId) ?? selected.versions[0]!.version}
          onChoose={(version) => review(workflowId, version)}
          rows={rows.filter((row) => row.workflowId === workflowId)}
          actions={actions.filter(({ input }) =>
            "workflowId" in input
              ? input.workflowId === workflowId
              : "enablementId" in input &&
                rows.some((row) => row.id === input.enablementId && row.workflowId === workflowId)
          )}
          runs={workflowRuns(workflowId, runs.rows)}
          libraryStatus={library.status}
          enablementStatus={status}
          blocked={enablementProblem}
          libraryProblem={library.problem}
          runProblem={runs.problem}
        />
      )}
    </Page>
  )
}
