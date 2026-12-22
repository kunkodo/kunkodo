import {
  WorkflowFeedPosition,
  type SessionSummary,
  type WorkflowEnablement,
  type WorkflowId,
  type WorkflowRun,
  type WorkflowRunChange,
  type WorkflowRunUpdate,
  type WorkflowStepRun,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Schema, Stream, type ManagedRuntime } from "effect"
import { AgentManagerClient } from "./AgentManagerClient.ts"
import {
  type Batch,
  CursorGap,
  feed,
  FeedDisconnected,
  type FeedStatus,
  type Store,
  type WrapCollection
} from "./Feed.ts"
import type { WorkflowVersionRow } from "./WorkstreamCollections.ts"

export type Manager = typeof AgentManagerClient.Service
export type ManagerRuntime = ManagedRuntime.ManagedRuntime<AgentManagerClient, never>

export type EnablementRow = WorkflowEnablement & { readonly cursor: number }
/** A run with its steps, in the order they started: a loop runs a step again. */
export type WorkflowRunRow = WorkflowRun & {
  readonly steps: readonly WorkflowStepRun[]
  readonly cursor: number
}

/**
 * Whether a run or a step is still under way. Only its end says so: a later
 * Agent Manager can add states this client does not know.
 */
export const isUnderWay = ({ endedAt }: { readonly endedAt: number | null }): boolean =>
  endedAt === null

const newestFirst = (left: WorkflowRunRow, right: WorkflowRunRow) =>
  right.createdAt - left.createdAt || right.runId.localeCompare(left.runId)

/** A workstream's runs on this Agent Manager, the newest first. */
export const workstreamRuns = (workstreamId: WorkstreamId, rows: Iterable<WorkflowRunRow>) =>
  Array.from(rows)
    .filter((run) => run.workstreamId === workstreamId)
    .toSorted(newestFirst)

/** A workflow's runs, in every workstream it was enabled for, the newest first. */
export const workflowRuns = (workflowId: WorkflowId, rows: Iterable<WorkflowRunRow>) =>
  Array.from(rows)
    .filter((run) => run.workflowId === workflowId)
    .toSorted(newestFirst)

/**
 * The run a session was started by, and the step of it, from the session's own
 * origin. `run` is undefined until the run feed has it.
 */
export function sessionRun(
  { workflow: origin }: Pick<SessionSummary, "workflow">,
  runs: { readonly get: (runId: string) => WorkflowRunRow | undefined }
) {
  return origin === undefined ? undefined : { origin, run: runs.get(origin.runId) }
}

/**
 * The newer version to offer for an enablement: the library's latest, once it is
 * past the version enabled and the last one declined. Undefined until both feeds
 * have caught up, since either alone can be old news (workflows 0019).
 */
export function offeredVersion(
  { workflowId, version, declinedVersion, enabled }: WorkflowEnablement,
  versions: Iterable<WorkflowVersionRow>,
  feeds: { readonly library: FeedStatus; readonly enablements: FeedStatus }
): WorkflowVersionRow | undefined {
  if (!enabled || feeds.library !== "live" || feeds.enablements !== "live") return undefined
  let latest: WorkflowVersionRow | undefined
  for (const row of versions)
    if (row.workflowId === workflowId && row.version > (latest?.version ?? 0)) latest = row
  return latest !== undefined && latest.version > Math.max(version, declinedVersion ?? 0)
    ? latest
    : undefined
}

type Position = WorkflowFeedPosition | undefined

// The cached rows' own version: raise it when what a change folds to changes.
const projection = 1
const isCheckpoint = Schema.is(
  Schema.Struct({ projection: Schema.Literal(projection), position: WorkflowFeedPosition })
)

interface Page<Row, Next> {
  readonly rows: readonly Row[]
  readonly position: WorkflowFeedPosition
  readonly next: Next | null
}

interface Projection<Row, Next> {
  readonly id: string
  readonly getKey: (row: Row) => string
  readonly readPage: (
    rpc: Manager,
    after: Next | undefined
  ) => Effect.Effect<Page<Row, Next>, Errors>
  /** A row that began on the page before goes on in this one. */
  readonly join?: (before: Row, more: Row) => Row
  /**
   * What a change makes of a row: undefined when it is not about one here, and
   * `"missing"` when it changes a row that is not held.
   */
  readonly fold: (
    change: WorkflowRunChange,
    get: (key: string) => Row | undefined,
    cursor: number
  ) => Row | undefined | "missing"
}
type Errors = Effect.Error<ReturnType<Manager["ListWorkflowRuns"]>>

interface Held<Row> {
  readonly rows: Map<string, Row>
  position: WorkflowFeedPosition
}

/**
 * The Agent Manager keeps only its latest changes. A client resumes from its
 * last position while it can; when the feed says `reset`, or there is nothing to
 * resume, it reads every page and follows from the first page's position. Each
 * row has the cursor it was read at, so what the pages already held is not
 * applied again.
 */
function source<Row extends { readonly cursor: number }, Next>(
  { getKey, readPage, join, fold }: Projection<Row, Next>,
  seed: unknown,
  cached: Iterable<Row>
) {
  type RowBatch = Batch<Row, Position>
  let held: Held<Row> | undefined = isCheckpoint(seed)
    ? { rows: new Map(Array.from(cached, (row) => [getKey(row), row])), position: seed.position }
    : undefined
  const batch = (
    { position }: Held<Row>,
    rows: readonly Row[],
    ready: boolean,
    snapshot = false
  ): RowBatch => ({ rows, position, ready, snapshot, checkpoint: { projection, position } })

  const load = (rpc: Manager): Stream.Stream<RowBatch, Errors | CursorGap | FeedDisconnected> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const rows = new Map<string, Row>()
        let page = yield* readPage(rpc, undefined)
        const { position } = page
        while (true) {
          for (const row of page.rows) {
            const before = rows.get(getKey(row))
            rows.set(getKey(row), before && join ? join(before, row) : row)
          }
          if (page.next === null) break
          page = yield* readPage(rpc, page.next)
          // Another database answered: these are not pages of one list.
          if (page.position.storeId !== position.storeId) return yield* new FeedDisconnected()
        }
        const loaded = { rows, position }
        held = loaded
        return Stream.concat(
          Stream.succeed(batch(loaded, [...rows.values()], false, true)),
          follow(rpc, loaded)
        )
      })
    )

  function follow(rpc: Manager, from: Held<Row>) {
    let reset = false
    let ready = false
    return rpc.WorkflowRunUpdates({ after: from.position }).pipe(
      Stream.takeWhile(({ change }) => {
        reset ||= change.type === "reset"
        return !reset
      }),
      Stream.mapArrayEffect(
        Effect.fnUntraced(function* (updates: readonly WorkflowRunUpdate[]) {
          const changed = new Map<string, Row>()
          const get = (key: string) => from.rows.get(key)
          for (const { cursor, change } of updates) {
            if (change.type === "caught_up") {
              ready = true
              continue
            }
            const row = fold(change, get, cursor)
            if (cursor !== from.position.cursor + 1 || row === "missing") {
              // Something is missing here. Only a fresh reading has it.
              held = undefined
              return yield* new CursorGap()
            }
            from.position = { ...from.position, cursor }
            if (row === undefined || cursor <= (get(getKey(row))?.cursor ?? 0)) continue
            from.rows.set(getKey(row), row)
            changed.set(getKey(row), row)
          }
          return [batch(from, [...changed.values()], ready)] as const
        })
      ),
      Stream.concat(
        Stream.suspend(() => {
          if (!reset) return Stream.empty
          held = undefined
          return Stream.concat(Stream.succeed(batch(from, [], false)), load(rpc))
        })
      )
    )
  }

  return (rpc: Manager, after: Position) => {
    // What was folded and never applied is read again.
    if (after !== undefined && held?.position.cursor !== after.cursor) held = undefined
    return held === undefined ? load(rpc) : follow(rpc, held)
  }
}

const enablementRows: Projection<EnablementRow, number> = {
  id: "workflow-enablements",
  getKey: (row) => row.id,
  readPage: (rpc, after) =>
    rpc
      .ListWorkflowEnablements({ includeDisabled: true, ...(after === undefined ? {} : { after }) })
      .pipe(
        Effect.map(({ enablements, position, next }) => ({
          rows: enablements.map((row) => ({ ...row, cursor: position.cursor })),
          position,
          next
        }))
      ),
  fold: (change, _get, cursor) =>
    change.type === "enablement" ? { ...change.enablement, cursor } : undefined
}

const runRows: Projection<WorkflowRunRow, NonNullable<RunPage["next"]>> = {
  id: "workflow-runs",
  getKey: (row) => row.runId,
  readPage: (rpc, after) =>
    rpc.ListWorkflowRuns(after === undefined ? {} : { after }).pipe(
      Effect.map(({ runs, position, next }) => ({
        rows: runs.map(({ run, steps }) => ({ ...run, steps, cursor: position.cursor })),
        position,
        next
      }))
    ),
  join: (before, { steps }) => ({ ...before, steps: [...before.steps, ...steps] }),
  fold: (change, get, cursor) => {
    switch (change.type) {
      case "run":
        return { ...change.run, steps: get(change.run.runId)?.steps ?? [], cursor }
      case "run_status": {
        const run = get(change.status.runId)
        return run === undefined ? "missing" : { ...run, ...change.status, cursor }
      }
      case "step": {
        const { step } = change
        const run = get(step.runId)
        if (run === undefined) return "missing"
        const at = run.steps.findIndex(
          ({ stepId, iteration }) => stepId === step.stepId && iteration === step.iteration
        )
        return {
          ...run,
          steps: at === -1 ? [...run.steps, step] : run.steps.with(at, step),
          cursor
        }
      }
      default:
        return undefined
    }
  }
}
type RunPage = Effect.Success<ReturnType<Manager["ListWorkflowRuns"]>>

export function workflowCollections(
  runtime: ManagerRuntime,
  wrap?: WrapCollection,
  reconnect?: Store<number>
) {
  const collection = <Row extends { readonly cursor: number }, Next>(rows: Projection<Row, Next>) =>
    feed<Row, Position, Manager, AgentManagerClient>({
      runtime,
      service: AgentManagerClient,
      wrap,
      id: rows.id,
      getKey: rows.getKey,
      initial: undefined,
      makeSource: (seed, cached) => source(rows, seed, cached),
      reconnect,
      reloadOnCommitFailure: true
    })
  return { enablements: collection(enablementRows), runs: collection(runRows) }
}
