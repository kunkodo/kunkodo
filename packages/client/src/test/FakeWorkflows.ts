import {
  EnablementId,
  ProjectId,
  StoreError,
  WorkflowId,
  WorkflowRunId,
  WorkstreamId,
  type WorkflowEnablement,
  type WorkflowRun,
  type WorkflowRunChange,
  type WorkflowRunPageCursor,
  type WorkflowRunUpdate,
  type WorkflowStepRun
} from "@kunkodo/protocol"
import { Effect, Queue, Stream } from "effect"
import type { ManagerHandlers } from "./FakeManager.ts"

const uuid = (kind: number, n: number) =>
  `0196000${kind}-1111-7111-8111-${String(n).padStart(12, "0")}`
export const workflowId = WorkflowId.make(uuid(1, 1))
export const workstreamId = WorkstreamId.make(uuid(2, 1))
export const projectId = ProjectId.make(uuid(3, 1))
export const enablementId = (n: number) => EnablementId.make(uuid(4, n))
export const runId = (n: number) => WorkflowRunId.make(`manual:${n}`)

export const enablement = (
  n: number,
  fields: Partial<WorkflowEnablement> = {}
): WorkflowEnablement => ({
  id: enablementId(n),
  workflowId,
  workflowName: "Review decisions",
  version: 1,
  workstreamId,
  projectId,
  enabled: true,
  syncing: false,
  declinedVersion: null,
  ...fields
})

export const run = (n: number, fields: Partial<WorkflowRun> = {}): WorkflowRun => ({
  runId: runId(n),
  enablementId: enablementId(1),
  workflowId,
  workflowName: "Review decisions",
  version: 1,
  projectId,
  workstreamId,
  trigger: { type: "manual", key: `start ${n}` },
  state: "running",
  currentStep: null,
  createdAt: n,
  endedAt: null,
  reason: null,
  ...fields
})

export const step = (
  n: number,
  iteration: number,
  fields: Partial<WorkflowStepRun> = {}
): WorkflowStepRun => ({
  runId: runId(n),
  stepId: "review",
  iteration,
  type: "agent",
  state: "running",
  sessionId: null,
  result: null,
  startedAt: iteration,
  endedAt: null,
  ...fields
})

/**
 * An Agent Manager's workflows: what it holds, a feed that keeps only its latest
 * changes, and pages of a size the test chooses.
 */
export const workflowStore = (options: { readonly stepsPerPage?: number } = {}) => {
  const { stepsPerPage = 100 } = options
  let storeId = "store"
  let first = 1
  let head = 0
  let log: WorkflowRunUpdate[] = []
  const enablements = new Map<string, WorkflowEnablement>()
  const runs = new Map<string, { run: WorkflowRun; steps: WorkflowStepRun[] }>()
  const listeners = new Set<Queue.Enqueue<WorkflowRunUpdate, StoreError>>()
  /** What clients asked for: the position they followed from, or a page. */
  const asked: Array<number | "runs" | "enablements"> = []
  const position = (cursor = head) => ({ storeId, cursor })

  function apply(change: WorkflowRunChange) {
    if (change.type === "enablement") enablements.set(change.enablement.id, change.enablement)
    if (change.type === "run") runs.set(change.run.runId, { run: change.run, steps: [] })
    if (change.type === "run_status") {
      const held = runs.get(change.status.runId)!
      held.run = { ...held.run, ...change.status }
    }
    if (change.type === "step") {
      const { steps } = runs.get(change.step.runId)!
      const at = steps.findIndex(
        ({ stepId, iteration }) =>
          stepId === change.step.stepId && iteration === change.step.iteration
      )
      steps.splice(at === -1 ? steps.length : at, 1, change.step)
    }
  }

  const handlers = {
    ListWorkflowEnablements: () =>
      Effect.sync(() => {
        asked.push("enablements")
        return { enablements: [...enablements.values()], position: position(), next: null }
      }),
    ListWorkflowRuns: ({ after }: { after?: WorkflowRunPageCursor }) =>
      Effect.sync(() => {
        asked.push("runs")
        // One run to a page, and no more of its steps than fit.
        const all = [...runs.values()]
        const at = after?.run ?? all.length
        const found = all[at - 1]
        if (found === undefined) return { runs: [], position: position(), next: null }
        const from = after?.step ?? 0
        const steps = found.steps.slice(from, from + stepsPerPage)
        const more = from + steps.length < found.steps.length
        return {
          runs: [{ run: found.run, steps }],
          position: position(),
          next: more
            ? { run: at, step: from + steps.length }
            : at > 1
              ? { run: at - 1, step: 0 }
              : null
        }
      }),
    WorkflowRunUpdates: ({ after }: { after?: { storeId: string; cursor: number } }) =>
      Stream.callback<WorkflowRunUpdate, StoreError>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const cursor = after?.cursor ?? 0
            asked.push(cursor)
            if (after?.storeId !== storeId || cursor < first - 1 || cursor > head) {
              Queue.offerUnsafe(queue, { cursor: head, change: { type: "reset" } })
              return
            }
            for (const update of log) if (update.cursor > cursor) Queue.offerUnsafe(queue, update)
            Queue.offerUnsafe(queue, { cursor: head, change: { type: "caught_up" } })
            listeners.add(queue)
          }),
          () =>
            Effect.sync(() => {
              listeners.delete(queue)
            })
        )
      )
  } satisfies Partial<ManagerHandlers>

  return {
    handlers,
    asked,
    position,
    publish(...changes: readonly WorkflowRunChange[]): number {
      for (const change of changes) {
        apply(change)
        const update = { cursor: ++head, change }
        log.push(update)
        for (const listener of listeners) Queue.offerUnsafe(listener, update)
      }
      return head
    },
    /** Forgets the changes so far, as after more than it keeps. */
    trim() {
      log = []
      first = head + 1
    },
    /** The data directory was replaced by an empty one. */
    replace() {
      storeId = "another"
      first = 1
      head = 0
      log = []
      runs.clear()
      enablements.clear()
    },
    disconnect: Effect.fnUntraced(function* () {
      for (const listener of listeners)
        yield* Queue.fail(listener, new StoreError({ message: "offline" }))
    })
  }
}
