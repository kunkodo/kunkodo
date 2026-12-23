import type { EnablementRow, WorkflowRunRow } from "@kunkodo/client"
import {
  EnablementId,
  makeLink,
  ManagerId,
  WorkflowId,
  WorkflowRunId,
  type Entry,
  type Workflow,
  type WorkflowDefinition,
  type WorkflowVersion
} from "@kunkodo/protocol"
import { entryId, workstream } from "./fakeCoordinator.ts"
import { now, project, sessionId } from "./fixtures.ts"

export const workflowWorkstream = workstream(7, { title: "Release readiness" })
export const workflowProject = project(1, { name: "Desktop" })
export const workflowId = WorkflowId.make("01a28007-0000-7000-8000-000000000001")
export const enablementId = EnablementId.make("01a28008-0000-7000-8000-000000000001")
export const runId = WorkflowRunId.make("release-check-1")
export const itemUrl = "https://github.com/kunkodo/kunkodo/issues/33"

export const agentStep = {
  id: "check",
  type: "agent",
  agent: "codex",
  mode: "workspace-write",
  session: "new",
  prompt: "Check the release notes against the last build."
} as const

export const writeStep = {
  id: "report",
  type: "write",
  target: { type: "address", url: itemUrl },
  action: { type: "comment", fromStep: "check" }
} as const

export const workflowVersions = (
  definitions: readonly WorkflowDefinition[] = [
    { name: "Check release", trigger: { type: "manual" }, steps: [agentStep] }
  ]
): readonly { readonly workflow: Workflow; readonly version: WorkflowVersion }[] => {
  return definitions.map((definition, index) => ({
    workflow: {
      id: workflowId,
      name: definition.name,
      latestVersion: index + 1,
      createdAt: now,
      updatedAt: now
    },
    version: {
      workflowId,
      version: index + 1,
      author: { type: "agent", name: "Codex" },
      session: { id: sessionId(1), turn: 2 },
      createdAt: now,
      body: { type: "data", definition }
    }
  }))
}

export const enablement = (fields: Partial<EnablementRow> = {}): EnablementRow => ({
  id: enablementId,
  workflowId,
  workflowName: "Check release",
  workstreamId: workflowWorkstream.id,
  projectId: workflowProject.id,
  version: 1,
  enabled: true,
  syncing: false,
  declinedVersion: null,
  cursor: 1,
  ...fields
})

export const workflowRun = (fields: Partial<WorkflowRunRow> = {}): WorkflowRunRow => ({
  runId,
  enablementId,
  workflowId,
  workflowName: "Check release",
  workstreamId: workflowWorkstream.id,
  projectId: workflowProject.id,
  version: 1,
  state: "running",
  currentStep: null,
  trigger: { type: "manual", key: "release-start" },
  createdAt: now,
  endedAt: null,
  reason: null,
  cursor: 2,
  steps: [],
  ...fields
})

export const workflowPointer = {
  id: entryId(90),
  workstreamId: workflowWorkstream.id,
  author: { type: "workflow", name: "Check release" },
  createdAt: now,
  body: {
    type: "workflow_pointer",
    workflow: { id: workflowId, name: "Check release", version: 1 },
    run: {
      managerId: ManagerId.make("01a28009-0000-7000-8000-000000000001"),
      runId,
      stepId: "report",
      iteration: 0
    },
    action: { type: "commented" },
    link: makeLink({ target: itemUrl })
  }
} satisfies Entry
