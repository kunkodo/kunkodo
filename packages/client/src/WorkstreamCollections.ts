import {
  type Attachment,
  type Change,
  ChangeEnvelope,
  ChangeLogId,
  type CheckBody,
  type DecisionEvent,
  type DecisionStale,
  type Entry,
  type EntryId,
  type EventRecord,
  type EvidenceBody,
  type ForgeItemMetadata,
  forgeItemRefOf,
  anyJiraSite,
  type Link,
  type Member,
  type Machine,
  type Invitation,
  type PointerBody,
  type SessionId,
  type Subscription,
  type Workflow,
  type WorkflowId,
  type WorkflowPointerBody,
  type WorkflowRunId,
  type WorkflowVersion,
  type Workstream,
  type WorkstreamId,
  deriveDecisionStates,
  subscriberSession
} from "@kunkodo/protocol"
import { Effect, Schema, Stream, type ManagedRuntime } from "effect"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { type Batch, CursorGap, feed, type Store, type WrapCollection } from "./Feed.ts"

export type Coordinator = typeof CoordinatorClient.Service
export type CoordinatorRuntime = ManagedRuntime.ManagedRuntime<CoordinatorClient, never>

export type MemberRow = Member & { readonly cursor: number }
export type MachineRow = Machine & { readonly cursor: number }
export type InvitationRow = Invitation & { readonly cursor: number }

export type WorkstreamRow = Workstream & { readonly cursor: number }
export type EntryRow = Entry & { readonly cursor: number }
export type SubscriptionRow = Subscription & { readonly cursor: number }
/** A session's event. An enabled workflow's has a change of its own. */
export type EventRow = EventRecord & { readonly sessionId: SessionId; readonly cursor: number }
export type DecisionEventRow = EventRow & { readonly event: DecisionEvent }
export type StaleEventRow = EventRow & { readonly event: DecisionStale }
export type ForgeItemRow = ForgeItemMetadata & { readonly cursor: number }
export type PointerRow = EntryRow & { readonly body: PointerBody }

/** A version as its change logged it: with the workflow as it was then. */
export type WorkflowVersionRow = WorkflowVersion & {
  readonly workflow: Workflow
  readonly cursor: number
}
export type WorkflowPointerRow = EntryRow & { readonly body: WorkflowPointerBody }

export type DecisionEvidence = Pick<
  EvidenceBody,
  "commits" | "files" | "cut" | "tests" | "span"
> & {
  readonly entryId: EntryId
  readonly turn: EvidenceBody["turn"]
  readonly late: boolean
}

export type StaleVerdict = NonNullable<CheckBody["stale"]>[number] & {
  readonly checkId: EntryId
  readonly turn: CheckBody["checkedTurn"]
}

/** The turn is openable when the Agent Manager on this machine knows the session. */
export function evidenceSessionTarget(
  evidence: DecisionEvidence,
  hasSession: (sessionId: SessionId) => boolean
) {
  const { id: sessionId, turn } = evidence.turn
  return hasSession(sessionId) ? { sessionId, turn } : undefined
}

export const workflowVersionKey = (workflowId: WorkflowId, version: number) =>
  `${workflowId}:${version}`

/** A workflow as it is now, and every version of it, the newest first. */
export interface LibraryWorkflow {
  readonly workflow: Workflow
  readonly versions: readonly WorkflowVersionRow[]
}

/**
 * The library, by name. A workflow is what its latest version's change says, so
 * its name and its versions are always of one reading.
 */
export function workflowLibrary(rows: Iterable<WorkflowVersionRow>): readonly LibraryWorkflow[] {
  const versions = Map.groupBy(rows, (row) => row.workflowId)
  return Array.from(versions.values(), (found) => {
    const newestFirst = found.toSorted((left, right) => right.version - left.version)
    return { workflow: newestFirst[0]!.workflow, versions: newestFirst }
  }).toSorted((left, right) => left.workflow.name.localeCompare(right.workflow.name))
}

/** The outside writes a run made, in the order they were recorded. */
export function runPointers(runId: WorkflowRunId, rows: Iterable<EntryRow>) {
  return Array.from(rows)
    .filter(
      (entry): entry is WorkflowPointerRow =>
        entry.body.type === "workflow_pointer" && entry.body.run.runId === runId
    )
    .toSorted((left, right) => left.cursor - right.cursor)
}

const isPointer = (entry: EntryRow): entry is PointerRow => entry.body.type === "pointer"

/** Use the recorded turn even if the session has since changed workstreams. */
export function sessionPointers(sessionId: SessionId, rows: Iterable<EntryRow>) {
  return Array.from(rows)
    .filter(isPointer)
    .filter(({ body }) => body.turn.id === sessionId)
    .toSorted((left, right) => left.cursor - right.cursor)
}

/** Canonical metadata key for a stored link, whose provider was read at write time. */
export function forgeItemUrlForLink({ kind, target, forge }: Link): string | undefined {
  if (forge === undefined) return undefined
  const item = forgeItemRefOf(target, forge.provider === "jira" ? anyJiraSite : undefined)
  return item?.kind === kind && item.forge.provider === forge.provider ? item.url : undefined
}

export function sessionEvents(sessionId: SessionId, rows: Iterable<EventRow>) {
  return Array.from(rows)
    .filter((row) => row.sessionId === sessionId)
    .toSorted(eventOrder)
}

const eventOrder = (a: EventRow, b: EventRow) =>
  a.createdAt - b.createdAt || a.id.localeCompare(b.id)

export const isDecisionEvent = (row: EventRow): row is DecisionEventRow =>
  row.event.type === "decision_disputed" || row.event.type === "decision_superseded"

export const isOutstanding = ({ delivery }: DecisionEventRow): boolean =>
  delivery.type === "pending" || delivery.type === "undelivered"

/** Outstanding dispute and supersede events alongside each session's latest. */
export function decisionEvents(decisionId: EntryId, rows: Iterable<EventRow>) {
  const events = Array.from(rows)
    .filter(isDecisionEvent)
    .filter(({ event }) => event.decisionId === decisionId)
    .toSorted(eventOrder)
  const latest = new Map(events.map((row) => [row.sessionId, row.id]))
  return events.filter((row) => isOutstanding(row) || latest.get(row.sessionId) === row.id)
}

/** The checker raised these events independently of the engineer's reviews. */
export function staleEvents(decisionId: EntryId, rows: Iterable<EventRow>) {
  return Array.from(rows)
    .filter(
      (row): row is StaleEventRow =>
        row.event.type === "decision_stale" && row.event.decisionId === decisionId
    )
    .toSorted(eventOrder)
}
/** A detach keeps its cursor and, when observed, the previous attachment's owner. */
export interface AttachmentRow {
  readonly sessionId: Attachment["sessionId"]
  readonly cursor: number
  readonly attachment: Attachment | null
  readonly detachedFrom?: Pick<Attachment, "sessionId" | "machineId">
}

/**
 * Where a projection is in a change log: whose, its first change, and the last
 * one applied. A log from before 0.9.0 has no identity.
 */
const Checkpoint = Schema.Struct({
  log: Schema.optionalKey(ChangeLogId),
  first: ChangeEnvelope,
  last: ChangeEnvelope
})
type Checkpoint = typeof Checkpoint.Type
// Null is an applied empty snapshot. Undefined lets the first run try its cache.
type Position = Checkpoint | null | undefined
const isCheckpoint = Schema.is(Checkpoint)
export const sameChange = Schema.toEquivalence(ChangeEnvelope)

function source<Row extends object>(
  seed: unknown,
  key: (row: Row) => string,
  project: (change: Change, cursor: number) => Row | undefined,
  committed: Iterable<Row>,
  merge?: (row: Row, previous: Row | undefined) => Row
) {
  return (rpc: Coordinator, after: Position) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const {
          changeLogId,
          changes: [first],
          headCursor
        } = yield* rpc.ReadChanges({ limit: 1 })
        const previous = after === undefined ? (isCheckpoint(seed) ? seed : undefined) : after
        let resume = false
        // Another log, by its identity, is read from the start. The changes at
        // both ends are compared all the same: one restored from a backup
        // keeps its identity, and can have others by now.
        if (
          previous &&
          first &&
          previous.log === changeLogId &&
          sameChange(previous.first, first) &&
          previous.last.cursor <= headCursor
        ) {
          const last =
            previous.last.cursor === 1
              ? first
              : (yield* rpc.ReadChanges({ afterCursor: previous.last.cursor - 1, limit: 1 }))
                  .changes[0]
          resume = last !== undefined && sameChange(previous.last, last)
        }
        let cursor = resume && previous ? previous.last.cursor : 0
        let snapshot = !resume
        const replay = new Map<string, Row>()
        // A resumed fold starts with the committed rows. On replay only this log's
        // earlier changes can supply a previous row.
        const prior =
          merge === undefined
            ? undefined
            : new Map(resume ? Array.from(committed, (row) => [key(row), row] as const) : [])
        type ProjectionBatch = Batch<Row, Position>
        const baseline: ProjectionBatch | undefined =
          cursor >= headCursor
            ? {
                rows: [],
                snapshot,
                position: resume ? previous : null,
                ready: true,
                synthetic: true
              }
            : undefined
        if (baseline) snapshot = false
        const updates = rpc.Changes({ afterCursor: cursor }).pipe(
          Stream.mapAccumEffect(
            () => first,
            (
              initial,
              envelope
            ): Effect.Effect<readonly [ChangeEnvelope, readonly ProjectionBatch[]], CursorGap> => {
              if (
                envelope.cursor !== cursor + 1 ||
                (cursor === 0 && initial !== undefined && !sameChange(initial, envelope))
              )
                return Effect.fail(new CursorGap())
              cursor = envelope.cursor
              const root = initial ?? envelope
              const position = {
                ...(changeLogId === undefined ? {} : { log: changeLogId }),
                first: root,
                last: envelope
              }
              let row = project(envelope.change, cursor)
              if (row !== undefined && prior !== undefined && merge !== undefined) {
                const id = key(row)
                row = merge(row, prior.get(id))
                prior.set(id, row)
              }
              const ready = cursor >= headCursor
              if (snapshot) {
                if (row !== undefined) replay.set(key(row), row)
                if (!ready) return Effect.succeed([root, []])
                snapshot = false
                const rows = [...replay.values()]
                replay.clear()
                return Effect.succeed([root, [{ rows, position, ready, snapshot: true }]])
              }
              return Effect.succeed([
                root,
                [{ rows: row === undefined ? [] : [row], position, ready, savePosition: true }]
              ])
            }
          )
        )
        return baseline ? Stream.concat(Stream.succeed(baseline), updates) : updates
      })
    )
}

export function workstreamCollections(
  runtime: CoordinatorRuntime,
  wrap?: WrapCollection,
  reconnect?: Store<number>
) {
  const projection = <Row extends object>(
    id: string,
    getKey: (row: Row) => string,
    project: (change: Change, cursor: number) => Row | undefined,
    merge?: (row: Row, previous: Row | undefined) => Row
  ) =>
    feed<Row, Position, Coordinator, CoordinatorClient>({
      runtime,
      service: CoordinatorClient,
      wrap,
      id,
      getKey,
      initial: undefined,
      makeSource: (seed, rows) => source(seed, getKey, project, rows, merge),
      reconnect,
      reloadOnCommitFailure: true
    })

  const workstreams = projection<WorkstreamRow>(
    "workstreams",
    (row) => row.id,
    (change, cursor) =>
      change.type === "workstream" ? { ...change.workstream, cursor } : undefined
  )
  const entries = projection<EntryRow>(
    "workstream-entries",
    (row) => row.id,
    (change, cursor) => (change.type === "entry" ? { ...change.entry, cursor } : undefined)
  )
  const attachments = projection<AttachmentRow>(
    "session-attachments",
    (row) => row.sessionId,
    (change, cursor) => {
      switch (change.type) {
        case "session_attached":
          return { sessionId: change.attachment.sessionId, attachment: change.attachment, cursor }
        case "session_detached":
          return { sessionId: change.sessionId, attachment: null, cursor }
        default:
          return undefined
      }
    },
    (row, previous) => {
      if (row.attachment !== null) return row
      const from = previous?.attachment ?? previous?.detachedFrom
      if (from === undefined) return row
      const { sessionId, machineId } = from
      const detachedFrom = machineId === undefined ? { sessionId } : { sessionId, machineId }
      return { ...row, detachedFrom }
    }
  )

  const subscriptions = projection<SubscriptionRow>(
    "subscriptions",
    (row) => row.id,
    (change, cursor) =>
      change.type === "subscription" ? { ...change.subscription, cursor } : undefined
  )
  const events = projection<EventRow>(
    "events",
    (row) => row.id,
    (change, cursor) => {
      if (change.type !== "event") return undefined
      const sessionId = subscriberSession(change.record.subscriber)
      return sessionId === undefined ? undefined : { ...change.record, sessionId, cursor }
    }
  )
  const forgeItems = projection<ForgeItemRow>(
    "forge-items",
    (row) => row.item.url,
    (change, cursor) => (change.type === "forge_item" ? { ...change.metadata, cursor } : undefined)
  )

  // Versions never change, and each change has the workflow as it is with it:
  // one projection holds the whole library.
  const workflowVersions = projection<WorkflowVersionRow>(
    "workflow-versions",
    (row) => workflowVersionKey(row.workflowId, row.version),
    (change, cursor) =>
      change.type === "workflow_version"
        ? { ...change.version, workflow: change.workflow, cursor }
        : undefined
  )

  const members = projection<MemberRow>(
    "team-members",
    (row) => row.id,
    (change, cursor) => (change.type === "member" ? { ...change.member, cursor } : undefined)
  )
  const machines = projection<MachineRow>(
    "team-machines",
    (row) => row.id,
    (change, cursor) => (change.type === "machine" ? { ...change.machine, cursor } : undefined)
  )
  const invitations = projection<InvitationRow>(
    "team-invitations",
    (row) => row.id,
    (change, cursor) =>
      change.type === "invitation" ? { ...change.invitation, cursor } : undefined
  )

  return {
    members,
    machines,
    invitations,
    workstreams,
    entries,
    attachments,
    subscriptions,
    events,
    forgeItems,
    workflowVersions
  }
}

/** Read from an iterable of reactive query results or from the committed collection. */
export function workstreamHistory(workstreamId: WorkstreamId, rows: Iterable<EntryRow>) {
  const entries = Array.from(rows)
    .filter((entry) => entry.workstreamId === workstreamId)
    .toSorted((left, right) => left.cursor - right.cursor)
  const evidenceByDecision = new Map<EntryId, DecisionEvidence>()
  const staleVerdictsByDecision = new Map<EntryId, StaleVerdict[]>()
  for (const { id, body } of entries) {
    if (body.type === "evidence") {
      const { commits, files, cut, tests, span, turn } = body
      const evidence = { entryId: id, commits, files, cut, tests, span, turn, late: false }
      for (const decisionId of body.decisions) evidenceByDecision.set(decisionId, evidence)
      const lateEvidence = { ...evidence, late: true }
      for (const decisionId of body.lateDecisions) evidenceByDecision.set(decisionId, lateEvidence)
    } else if (body.type === "check") {
      for (const verdict of body.stale ?? []) {
        const reading = { ...verdict, checkId: id, turn: body.checkedTurn }
        const earlier = staleVerdictsByDecision.get(verdict.decisionId)
        if (earlier === undefined) staleVerdictsByDecision.set(verdict.decisionId, [reading])
        else earlier.push(reading)
      }
    }
  }
  return {
    entries,
    decisions: deriveDecisionStates(entries),
    evidenceByDecision,
    staleVerdictsByDecision,
    pointers: entries.filter(isPointer)
  }
}
