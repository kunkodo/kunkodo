import type { WorkstreamRow } from "@kunkodo/client"
import type { WorkstreamId } from "@kunkodo/protocol"
import { useParams } from "@tanstack/react-router"
import type { AppClient } from "../AppContext.tsx"
import { useDraft } from "../AppMemory.tsx"
import {
  DecisionSection,
  decisionDraftKey,
  decisionFormId
} from "../components/workstream/DecisionForm.tsx"
import { EntryLog } from "../components/workstream/EntryLog.tsx"
import { NoteComposer } from "../components/workstream/NoteComposer.tsx"
import { WorkstreamDetails } from "../components/workstream/WorkstreamDetails.tsx"
import { WorkstreamWorkflowRuns } from "../components/workflow/WorkflowRunList.tsx"
import { WorkstreamProjects } from "../components/workstream/WorkstreamProjects.tsx"
import { WorkstreamSessions } from "../components/workstream/WorkstreamSessions.tsx"
import { useSessionSummaries } from "../hooks/useLists.ts"
import { useSessionPlaces } from "../hooks/useTeam.ts"
import {
  useCoordinator,
  useCoordinatorProblem,
  useWorkstreamHistory,
  useWorkstreamProjects,
  useWorkstreamSessions,
  useWorkstreams,
  useWorkstreamsBlocked
} from "../hooks/useWorkstreams.ts"
import { type DecisionDraft, withSupersede } from "../lib/decisionForm.ts"
import { noProjects } from "../lib/workstreamProjects.ts"
import { Page } from "./Page.tsx"

type Coordinator = AppClient["coordinator"]

function WorkstreamContent({
  workstream,
  coordinator,
  unavailable
}: {
  readonly workstream: WorkstreamRow
  readonly coordinator: Coordinator
  readonly unavailable: string | undefined
}) {
  const workstreamId = workstream.id
  const { entries, decisions, evidenceByDecision, ready } = useWorkstreamHistory(workstreamId)
  const attached = useWorkstreamSessions(workstreamId)
  const { sessions, ready: sessionsReady } = useSessionSummaries()
  const { place } = useSessionPlaces()
  const blocked = useWorkstreamsBlocked()
  const touched = useWorkstreamProjects()
  const [, setDecisionDraft] = useDraft<DecisionDraft | undefined>(
    decisionDraftKey(workstreamId),
    undefined
  )
  return (
    <Page title={workstream.title} className="max-w-3xl">
      {unavailable === undefined ? null : (
        <p className="rounded-md border px-3 py-2 text-sm text-muted-foreground">{unavailable}</p>
      )}
      <WorkstreamDetails
        workstream={workstream}
        unavailable={blocked}
        onEdit={(input) => coordinator.updateWorkstream({ ...input, workstreamId })}
      />
      <section aria-labelledby="workstream-projects" className="flex flex-col gap-2">
        <h2 id="workstream-projects" className="text-sm font-semibold">
          Projects
        </h2>
        <WorkstreamProjects
          touched={touched.byWorkstream.get(workstreamId) ?? noProjects}
          waiting={touched.waiting}
        />
      </section>
      <section aria-labelledby="workstream-sessions" className="flex flex-col gap-2">
        <h2 id="workstream-sessions" className="text-sm font-semibold">
          Sessions
        </h2>
        <WorkstreamSessions
          lines={attached.sessions.map((line) => ({
            ...line,
            owner: place(line.sessionId).owner
          }))}
          sessions={sessions}
          ready={attached.ready}
          listed={sessionsReady}
        />
      </section>
      <WorkstreamWorkflowRuns workstreamId={workstreamId} />
      <section aria-labelledby="workstream-log" className="flex flex-col gap-2">
        <h2 id="workstream-log" className="text-sm font-semibold">
          Log
        </h2>
        {entries.length === 0 && !ready ? (
          <p className="text-sm text-muted-foreground">Loading the log…</p>
        ) : (
          <EntryLog
            entries={entries}
            decisions={decisions}
            evidence={evidenceByDecision}
            sessions={sessions}
            workstreamId={workstreamId}
            unavailable={blocked}
            onSupersede={(decisionId) => {
              setDecisionDraft((before) => withSupersede(before, decisionId))
              // Into view once it renders, and the keyboard to its choice.
              requestAnimationFrame(() => {
                const form = document.getElementById(decisionFormId)
                form?.scrollIntoView({ block: "start" })
                form?.querySelector("textarea")?.focus()
              })
            }}
          />
        )}
        <DecisionSection
          workstreamId={workstreamId}
          entries={entries}
          decisions={decisions}
          unavailable={blocked}
        />
        <NoteComposer
          draftKey={workstreamId}
          unavailable={blocked}
          shows={(answer) => entries.some((entry) => entry.id === answer.entry.id)}
          onWrite={({ text, idempotencyKey }) =>
            coordinator.writeEntry({ workstreamId, idempotencyKey, entry: { type: "note", text } })
          }
        />
      </section>
    </Page>
  )
}

/**
 * A workstream's page: its title, stage, brief and links, which the engineer
 * edits; the projects its sessions are in; its sessions; and its log, where
 * decisions are reviewed and superseded, and the engineer writes decisions
 * and notes. Read from the Coordinator's feeds, and from
 * the cache while the Coordinator is unavailable, which the page says.
 */
export function WorkstreamPage() {
  const coordinator = useCoordinator()
  const { workstreamId } = useParams({ from: "/workstreams/$workstreamId" })
  const { workstreams, ready } = useWorkstreams()
  const unavailable = useCoordinatorProblem()
  const workstream = workstreams.find((candidate) => candidate.id === workstreamId)
  if (workstream === undefined)
    return ready ? (
      <Page
        title="No such workstream"
        description="The Workstream Coordinator has no workstream by this id."
      />
    ) : (
      <Page title="Loading the workstream…" description={unavailable} />
    )
  return (
    <WorkstreamContent
      key={workstream.id satisfies WorkstreamId}
      workstream={workstream}
      coordinator={coordinator}
      unavailable={unavailable}
    />
  )
}
