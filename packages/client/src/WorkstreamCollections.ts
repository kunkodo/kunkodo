import {
  type Attachment,
  type Change,
  ChangeEnvelope,
  type Entry,
  type EventRecord,
  type ForgeItemMetadata,
  type Subscription,
  type Workstream,
  type WorkstreamId,
  deriveDecisionStates
} from "@kunkodo/protocol"
import { Effect, Schema, Stream, type ManagedRuntime } from "effect"
import { CoordinatorClient } from "./CoordinatorClient.ts"
import { type Batch, CursorGap, feed, type Store, type WrapCollection } from "./Feed.ts"

export type Coordinator = typeof CoordinatorClient.Service
export type CoordinatorRuntime = ManagedRuntime.ManagedRuntime<CoordinatorClient, never>

export type WorkstreamRow = Workstream & { readonly cursor: number }
export type EntryRow = Entry & { readonly cursor: number }
export type SubscriptionRow = Subscription & { readonly cursor: number }
export type EventRow = EventRecord & { readonly cursor: number }
export type ForgeItemRow = ForgeItemMetadata & { readonly cursor: number }
/** A detach keeps the log position that removed the previous attachment. */
export interface AttachmentRow {
  readonly sessionId: Attachment["sessionId"]
  readonly cursor: number
  readonly attachment: Attachment | null
}

const Checkpoint = Schema.Struct({ first: ChangeEnvelope, last: ChangeEnvelope })
type Checkpoint = typeof Checkpoint.Type
// Null is an applied empty snapshot. Undefined lets the first run try its cache.
type Position = Checkpoint | null | undefined
const isCheckpoint = Schema.is(Checkpoint)
const sameChange = Schema.toEquivalence(ChangeEnvelope)

function source<Row extends object>(
  seed: unknown,
  key: (row: Row) => string,
  project: (change: Change, cursor: number) => Row | undefined
) {
  return (rpc: Coordinator, after: Position) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const {
          changes: [first],
          headCursor
        } = yield* rpc.ReadChanges({ limit: 1 })
        const previous = after === undefined ? (isCheckpoint(seed) ? seed : undefined) : after
        let resume = false
        if (
          previous &&
          first &&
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
              const position = { first: root, last: envelope }
              const row = project(envelope.change, cursor)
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
    project: (change: Change, cursor: number) => Row | undefined
  ) =>
    feed<Row, Position, Coordinator, CoordinatorClient>({
      runtime,
      service: CoordinatorClient,
      wrap,
      id,
      getKey,
      initial: undefined,
      makeSource: (seed) => source(seed, getKey, project),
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
    (change, cursor) => (change.type === "event" ? { ...change.record, cursor } : undefined)
  )
  const forgeItems = projection<ForgeItemRow>(
    "forge-items",
    (row) => row.item.url,
    (change, cursor) => (change.type === "forge_item" ? { ...change.metadata, cursor } : undefined)
  )

  return { workstreams, entries, attachments, subscriptions, events, forgeItems }
}

/** Read from an iterable of reactive query results or from the committed collection. */
export function workstreamHistory(workstreamId: WorkstreamId, rows: Iterable<EntryRow>) {
  const entries = Array.from(rows)
    .filter((entry) => entry.workstreamId === workstreamId)
    .toSorted((left, right) => left.cursor - right.cursor)
  return { entries, decisions: deriveDecisionStates(entries) }
}
