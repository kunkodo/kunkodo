import type { WorkstreamRow } from "@kunkodo/client"
import type { WorkstreamId } from "@kunkodo/protocol"
import { useParams } from "@tanstack/react-router"
import type { AppClient } from "../AppContext.tsx"
import { EntryLog } from "../components/workstream/EntryLog.tsx"
import { NoteComposer } from "../components/workstream/NoteComposer.tsx"
import { WorkstreamDetails } from "../components/workstream/WorkstreamDetails.tsx"
import { WorkstreamProjects } from "../components/workstream/WorkstreamProjects.tsx"
import { WorkstreamSessions } from "../components/workstream/WorkstreamSessions.tsx"
import { useSessionSummaries } from "../hooks/useLists.ts"
import {
  useCoordinator,
  useCoordinatorProblem,
  useWorkstreamHistory,
  useWorkstreamProjects,
  useWorkstreamSessions,
  useWorkstreams,
  useWorkstreamsBlocked
} from "../hooks/useWorkstreams.ts"
import { noProjects } from "../lib/workstreamProjects.ts"
import { NoCoordinatorPage } from "./CreateWorkstreamPage.tsx"
import { Page } from "./Page.tsx"

type Coordinator = NonNullable<AppClient["coordinator"]>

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
  const { entries, decisions, ready } = useWorkstreamHistory(workstreamId)
  const attached = useWorkstreamSessions(workstreamId)
  const { sessions } = useSessionSummaries()
  const blocked = useWorkstreamsBlocked()
  const touched = useWorkstreamProjects()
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
        <WorkstreamSessions lines={attached.sessions} sessions={sessions} ready={attached.ready} />
      </section>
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
            sessions={sessions}
            unavailable={blocked}
            onReview={(input) => coordinator.reviewDecision({ ...input, workstreamId })}
          />
        )}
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
 * decisions are approved or disputed and the engineer writes notes. Read from the Coordinator's feeds, and from
 * the cache while the Coordinator is unavailable, which the page says.
 */
export function WorkstreamPage() {
  const coordinator = useCoordinator()
  const { workstreamId } = useParams({ from: "/workstreams/$workstreamId" })
  const { workstreams, ready } = useWorkstreams()
  const unavailable = useCoordinatorProblem()
  if (coordinator === undefined) return <NoCoordinatorPage />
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
