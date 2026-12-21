import {
  AgentEntryInput,
  Attachment,
  type Author,
  type Change,
  ChangeCursor,
  CheckerWriteForbidden,
  type CheckEntryInput,
  decisionSourceTrustProblem,
  deriveDecisionStates,
  type DisplayName,
  Entry,
  EntryId,
  EntrySession,
  type EntrySessionStamp,
  type EvidenceEntryInput,
  forgeItemRefOf,
  type IdempotencyKey,
  type IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  type KnownAgentEvent,
  type KnownWorkstreamStage,
  Link,
  NotSessionTurn,
  NotSessionWorkstream,
  type PersonEntryInput,
  PointerEntryInput,
  ReviewConflict,
  SessionAlreadyAttached,
  SessionId,
  SessionNotAttached,
  SessionNotChecker,
  type StoreError,
  Workstream,
  WorkstreamId,
  WorkstreamNotFound
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange } from "./ChangeLog.ts"
import { decisionTargetKey, makeEventRows } from "./EventRows.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { type Idempotency, makeWrites } from "./Keyed.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

export type { Idempotency, KeyScope } from "./Keyed.ts"

type AgentName = typeof DisplayName.Type

interface SessionEntry<Body> {
  readonly session: EntrySessionStamp
  readonly agent: AgentName
  readonly workstreamId: WorkstreamId
  readonly body: Body
}

/** What the Agent Manager writes for a session, apart from what its agent writes. */
type ManagerEntryInput = CheckEntryInput | EvidenceEntryInput | PointerEntryInput

const authored = <Body extends AgentEntryInput | ManagerEntryInput>({
  session,
  agent,
  workstreamId,
  body
}: SessionEntry<Body>) => ({
  workstreamId,
  author: { type: "agent" as const, name: agent },
  session,
  body
})

export interface NewWorkstream {
  readonly title: Workstream["title"]
  readonly brief?: string
  readonly stage?: KnownWorkstreamStage
  readonly links?: ReadonlyArray<Link>
}

export interface WorkstreamEdit {
  readonly workstreamId: WorkstreamId
  readonly title?: Workstream["title"]
  readonly brief?: string
  readonly stage?: KnownWorkstreamStage
  readonly links?: ReadonlyArray<Link>
}

/** A workstream as written, and the cursor of its change. */
export const WrittenWorkstream = Schema.Struct({ workstream: Workstream, cursor: ChangeCursor })
export type WrittenWorkstream = typeof WrittenWorkstream.Type

export const WrittenEntry = Schema.Struct({ entry: Entry, cursor: ChangeCursor })
export type WrittenEntry = typeof WrittenEntry.Type

export const WrittenAttachment = Schema.Struct({ attachment: Attachment, cursor: ChangeCursor })
export type WrittenAttachment = typeof WrittenAttachment.Type

const Detached = Schema.Struct({ cursor: ChangeCursor })

/** A session started in a workstream: the workstream, as it is after it. */
export const StartedSession = Schema.Struct({
  workstream: Workstream,
  attachment: Attachment,
  cursor: ChangeCursor
})
export type StartedSession = typeof StartedSession.Type

export interface WorkstreamDetail {
  readonly workstream: Workstream
  readonly sessions: ReadonlyArray<Attachment>
}

const StoredLinks = Schema.fromJsonString(Schema.Array(Link))
const WorkstreamRow = Schema.Struct({ ...Workstream.fields, links: StoredLinks })

const StoredEntry = Schema.fromJsonString(Entry)
const EntryRow = Schema.Struct({ id: EntryId, entry: StoredEntry })

const AttachmentRow = Schema.Struct({ ...Attachment.fields, cursor: ChangeCursor })
type AttachmentRow = typeof AttachmentRow.Type

const toAttachment = ({ sessionId, workstreamId, attachedAt }: AttachmentRow): Attachment => ({
  sessionId,
  workstreamId,
  attachedAt
})

const workstreamColumns = (sql: SqlClient.SqlClient) => sql`
  id, title, brief, stage, links_json AS links, created_at AS "createdAt", updated_at AS "updatedAt"
`

/**
 * Workstreams, their entries and the sessions in them (workstream-coordinator-core
 * 0010–0014).
 *
 * Every write runs in a transaction of its own, which also appends its changes
 * to the log and records its idempotency key, and returns once that is
 * committed. The feed's subscribers are woken after the commit, through
 * `sql.afterCommit`. A retry with a key already
 * used in its scope writes nothing and answers as the first call did. The
 * key is checked first, so a retry is answered even when the call would now
 * fail.
 *
 * Entries are only ever inserted. Reviews, supersedes and checks reference
 * entries of the expected kind already in the same workstream.
 */
export class WorkstreamStore extends Context.Service<
  WorkstreamStore,
  {
    readonly listWorkstreams: Effect.Effect<ReadonlyArray<Workstream>, StoreError>
    /** With its sessions, oldest attachment first. */
    getWorkstream(
      workstreamId: WorkstreamId
    ): Effect.Effect<WorkstreamDetail, WorkstreamNotFound | StoreError>
    /** In log order. */
    listEntries(
      workstreamId: WorkstreamId
    ): Effect.Effect<ReadonlyArray<Entry>, WorkstreamNotFound | StoreError>
    findSessionWorkstream(sessionId: SessionId): Effect.Effect<Workstream | null, StoreError>
    /**
     * When the session was last taken out of a workstream, in Unix
     * milliseconds, or null if it never was. It may be in one again since.
     */
    lastDetachedAt(sessionId: SessionId): Effect.Effect<number | null, StoreError>
    /** In the backlog unless a stage is given. */
    createWorkstream(
      idempotency: Idempotency,
      input: NewWorkstream
    ): Effect.Effect<WrittenWorkstream, IdempotencyKeyReused | StoreError>
    updateWorkstream(
      idempotency: Idempotency,
      edit: WorkstreamEdit
    ): Effect.Effect<WrittenWorkstream, WorkstreamNotFound | IdempotencyKeyReused | StoreError>
    /**
     * An entry by the engineer, or anyone else the caller names. A review
     * with `seenThrough` is refused once a person's review of one of its
     * targets is in the log after that cursor; a retry of a key already
     * written answers as the first call did, before that check. With
     * `tellAgent`, a dispute or a supersede records an event for each live
     * subscriber of each decision it disputes or supersedes, in the same
     * transaction (events-integrations 0003); the cursor is the last
     * change's.
     */
    writeEntry(
      idempotency: Idempotency,
      entry: {
        readonly workstreamId: WorkstreamId
        readonly author: Author
        readonly body: PersonEntryInput
        readonly seenThrough?: number
        readonly tellAgent?: boolean
      }
    ): Effect.Effect<
      WrittenEntry,
      | WorkstreamNotFound
      | InvalidDecisionReference
      | InvalidDecisionSourceTrust
      | ReviewConflict
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * An entry by a session's agent, to the workstream the session is in now,
     * which must be the one it names. Its key is in the session's scope. A
     * decision subscribes the session to it, in the same transaction
     * (events-integrations 0002); the cursor is that subscription's change.
     */
    writeSessionEntry(
      key: IdempotencyKey,
      entry: SessionEntry<AgentEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | CheckerWriteForbidden
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidDecisionReference
      | InvalidDecisionSourceTrust
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * A check from a session the Agent Manager declared a checker at startup.
     * Its stale verdicts name approved decisions of the workstream that are
     * not stale, and each `upended` one records a `decision_stale` event for
     * every live follower of the decision, in the same transaction
     * (evidence-pointers-jira 0003); the cursor is the last change's.
     */
    writeSessionCheck(
      key: IdempotencyKey,
      entry: SessionEntry<CheckEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | SessionNotChecker
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidDecisionReference
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * The evidence of a turn of an ordinary session, written by the Agent
     * Manager in its name, to the workstream the session is in now (0002).
     * Its turn is the session's, not after the stamp's, and its decisions
     * are the session's in that workstream, written by that turn.
     */
    writeSessionEvidence(
      key: IdempotencyKey,
      entry: SessionEntry<EvidenceEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | CheckerWriteForbidden
      | SessionNotAttached
      | NotSessionWorkstream
      | NotSessionTurn
      | InvalidDecisionReference
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * An outside action of an ordinary session's agent, written by the Agent
     * Manager in its name, as `writeSessionEvidence` is (0004). The session
     * follows the item it links in the same transaction, unless it closed;
     * the cursor is that subscription's when it is new.
     */
    writeSessionPointer(
      key: IdempotencyKey,
      entry: SessionEntry<PointerEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | CheckerWriteForbidden
      | SessionNotAttached
      | NotSessionWorkstream
      | NotSessionTurn
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * Attaches a session, or moves it, leaving every stage as it is. In that
     * workstream already, it changes nothing, and answers with the cursor that
     * attached it.
     */
    attachSession(
      idempotency: Idempotency,
      sessionId: SessionId,
      workstreamId: WorkstreamId
    ): Effect.Effect<WrittenAttachment, WorkstreamNotFound | IdempotencyKeyReused | StoreError>
    detachSession(
      idempotency: Idempotency,
      sessionId: SessionId
    ): Effect.Effect<
      { readonly cursor: number },
      SessionNotAttached | IdempotencyKeyReused | StoreError
    >
    /**
     * A new active workstream, with the session attached, for a session that
     * is in none. Its key is in the session's scope.
     */
    createSessionWorkstream(
      key: IdempotencyKey,
      sessionId: SessionId,
      input: Omit<NewWorkstream, "stage">
    ): Effect.Effect<
      StartedSession,
      CheckerWriteForbidden | SessionAlreadyAttached | IdempotencyKeyReused | StoreError
    >
    /**
     * Attaches a session that is starting now, and is in no workstream. A
     * workstream in the backlog or done becomes active. Its key is in the
     * session's scope. A checker declaration survives moves and detachment.
     */
    attachStartedSession(
      key: IdempotencyKey,
      sessionId: SessionId,
      workstreamId: WorkstreamId,
      role?: "checker"
    ): Effect.Effect<
      StartedSession,
      WorkstreamNotFound | SessionAlreadyAttached | IdempotencyKeyReused | StoreError
    >
  }
>()("kunkodo/workstream-coordinator/WorkstreamStore") {
  static readonly layer = Layer.effect(
    WorkstreamStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const feed = yield* ChangeFeed
      const ids = yield* IdGenerator
      const { keyed } = makeWrites("WorkstreamStore", sql, feed)
      const appendChange = makeAppendChange(sql)
      const events = makeEventRows(sql, appendChange, ids)

      const findWorkstreams = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Unknown,
        execute: () =>
          sql`SELECT ${workstreamColumns(sql)} FROM workstreams ORDER BY created_at, id`
      })

      const findWorkstream = SqlSchema.findOneOption({
        Request: WorkstreamId,
        Result: WorkstreamRow,
        execute: (id) => sql`SELECT ${workstreamColumns(sql)} FROM workstreams WHERE id = ${id}`
      })

      const insertWorkstream = SqlSchema.void({
        Request: WorkstreamRow,
        execute: (row) =>
          sql`
            INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
            VALUES (${row.id}, ${row.title}, ${row.brief}, ${row.stage}, ${row.links},
                    ${row.createdAt}, ${row.updatedAt})
          `
      })

      const updateWorkstreamRow = SqlSchema.void({
        Request: WorkstreamRow,
        execute: (row) =>
          sql`
            UPDATE workstreams
            SET title = ${row.title}, brief = ${row.brief}, stage = ${row.stage},
                links_json = ${row.links}, updated_at = ${row.updatedAt}
            WHERE id = ${row.id}
          `
      })

      const findEntries = SqlSchema.findAll({
        Request: WorkstreamId,
        Result: Schema.Unknown,
        execute: (workstreamId) =>
          sql`
            SELECT id, entry_json AS entry FROM entries
            WHERE workstream_id = ${workstreamId}
            ORDER BY cursor
          `
      })

      // What a decision's status rests on (`deriveDecisionStates`), in log
      // order; unread, so that the caller decides what a bad row means.
      const findStatusEntries = SqlSchema.findAll({
        Request: WorkstreamId,
        Result: Schema.Unknown,
        execute: (workstreamId) =>
          sql`
            SELECT id, entry_json AS entry FROM entries
            WHERE workstream_id = ${workstreamId} AND kind IN ('decision', 'review', 'check')
            ORDER BY cursor
          `
      })

      const findReviewsAfter = SqlSchema.findAll({
        Request: Schema.Struct({ workstreamId: WorkstreamId, after: Schema.Number }),
        Result: Schema.Unknown,
        execute: ({ workstreamId, after }) =>
          sql`
            SELECT id, entry_json AS entry FROM entries
            WHERE workstream_id = ${workstreamId} AND kind = 'review' AND cursor > ${after}
            ORDER BY cursor
          `
      })

      const insertEntry = SqlSchema.void({
        Request: Schema.Struct({
          id: EntryId,
          workstreamId: WorkstreamId,
          cursor: ChangeCursor,
          kind: Schema.String,
          entry: StoredEntry
        }),
        execute: ({ id, workstreamId, cursor, kind, entry }) =>
          sql`
            INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
            VALUES (${id}, ${workstreamId}, ${kind}, ${cursor}, ${entry})
          `
      })

      const findReferences = SqlSchema.findAll({
        Request: Schema.NonEmptyArray(EntryId),
        Result: Schema.Struct({
          id: EntryId,
          kind: Schema.String,
          workstreamId: WorkstreamId,
          entry: Schema.fromJsonString(Schema.Struct({ session: Schema.optionalKey(EntrySession) }))
        }),
        execute: (entryIds) =>
          sql`
            SELECT id, kind, workstream_id AS "workstreamId",
              entry_json AS entry FROM entries
            WHERE id IN ${sql.in(entryIds)}
          `
      })

      const attachmentColumns = sql`
        session_id AS "sessionId", workstream_id AS "workstreamId", attached_at AS "attachedAt", cursor
      `

      const findAttachment = SqlSchema.findOneOption({
        Request: SessionId,
        Result: AttachmentRow,
        execute: (sessionId) =>
          sql`SELECT ${attachmentColumns} FROM session_attachments WHERE session_id = ${sessionId}`
      })

      const findChecker = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ sessionId: SessionId }),
        execute: (sessionId) =>
          sql`SELECT session_id AS "sessionId" FROM checker_sessions WHERE session_id = ${sessionId}`
      })

      const declareChecker = SqlSchema.void({
        Request: SessionId,
        execute: (sessionId) =>
          sql`
            INSERT INTO checker_sessions (session_id) VALUES (${sessionId})
            ON CONFLICT (session_id) DO NOTHING
          `
      })

      const findSessions = SqlSchema.findAll({
        Request: WorkstreamId,
        Result: AttachmentRow,
        execute: (workstreamId) =>
          sql`
            SELECT ${attachmentColumns} FROM session_attachments
            WHERE workstream_id = ${workstreamId}
            ORDER BY attached_at, session_id
          `
      })

      const upsertAttachment = SqlSchema.void({
        Request: AttachmentRow,
        execute: (row) =>
          sql`
            INSERT INTO session_attachments (session_id, workstream_id, attached_at, cursor)
            VALUES (${row.sessionId}, ${row.workstreamId}, ${row.attachedAt}, ${row.cursor})
            ON CONFLICT (session_id) DO UPDATE
            SET workstream_id = excluded.workstream_id, attached_at = excluded.attached_at,
                cursor = excluded.cursor
          `
      })

      const deleteAttachment = SqlSchema.void({
        Request: SessionId,
        execute: (sessionId) => sql`DELETE FROM session_attachments WHERE session_id = ${sessionId}`
      })

      const findDetachment = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ detachedAt: Schema.Int }),
        execute: (sessionId) =>
          sql`
            SELECT detached_at AS "detachedAt" FROM session_detachments
            WHERE session_id = ${sessionId}
          `
      })

      const recordDetachment = SqlSchema.void({
        Request: Schema.Struct({ sessionId: SessionId, at: Schema.Int, cursor: ChangeCursor }),
        execute: ({ sessionId, at, cursor }) =>
          sql`
            INSERT INTO session_detachments (session_id, detached_at, cursor)
            VALUES (${sessionId}, ${at}, ${cursor})
            ON CONFLICT (session_id) DO UPDATE
            SET detached_at = excluded.detached_at, cursor = excluded.cursor
          `
      })

      const findSessionWorkstreamRow = SqlSchema.findOneOption({
        Request: SessionId,
        Result: WorkstreamRow,
        execute: (sessionId) =>
          sql`
            SELECT ${workstreamColumns(sql)} FROM workstreams
            WHERE id = (SELECT workstream_id FROM session_attachments WHERE session_id = ${sessionId})
          `
      })

      const requireWorkstream = Effect.fnUntraced(function* (workstreamId: WorkstreamId) {
        const found = yield* findWorkstream(workstreamId)
        if (Option.isNone(found)) return yield* new WorkstreamNotFound({ workstreamId })
        return found.value
      })

      const logWorkstream = Effect.fnUntraced(function* (workstream: Workstream, now: number) {
        const change: Change = { type: "workstream", workstream }
        return yield* appendChange(change, now)
      })

      const newWorkstream = Effect.fnUntraced(function* (
        input: NewWorkstream,
        stage: KnownWorkstreamStage,
        now: number
      ) {
        const workstream: Workstream = {
          id: yield* ids.workstreamId,
          title: input.title,
          brief: input.brief ?? "",
          stage,
          links: input.links ?? [],
          createdAt: now,
          updatedAt: now
        }
        yield* insertWorkstream(workstream)
        const { cursor } = yield* logWorkstream(workstream, now)
        return { workstream, cursor }
      })

      const attach = Effect.fnUntraced(function* (
        sessionId: SessionId,
        workstreamId: WorkstreamId,
        movedFrom: WorkstreamId | undefined,
        now: number
      ) {
        const attachment: Attachment = { sessionId, workstreamId, attachedAt: now }
        const change: Change =
          movedFrom === undefined
            ? { type: "session_attached", attachment }
            : { type: "session_attached", attachment, movedFrom }
        const { cursor } = yield* appendChange(change, now)
        yield* upsertAttachment({ ...attachment, cursor })
        return { attachment, cursor }
      })

      // A decision of this workstream, already in the log, for each id; with
      // `within`, one that session wrote in a turn it takes, or the problem
      // given.
      const checkReferences = Effect.fnUntraced(function* (
        workstreamId: WorkstreamId,
        entryIds: ReadonlyArray<EntryId>,
        within?: {
          readonly sessionId: SessionId
          readonly takes: (turn: number) => boolean
          readonly problem: "outside_checked_turn" | "outside_turn"
        }
      ) {
        const [first, ...rest] = entryIds
        if (first === undefined) return
        const found = new Map((yield* findReferences([first, ...rest])).map((row) => [row.id, row]))
        for (const entryId of entryIds) {
          const row = found.get(entryId)
          const problem =
            row === undefined
              ? "missing"
              : row.kind !== "decision"
                ? "not_a_decision"
                : row.workstreamId !== workstreamId
                  ? "other_workstream"
                  : within !== undefined &&
                      (row.entry.session?.id !== within.sessionId ||
                        !within.takes(row.entry.session.turn))
                    ? within.problem
                    : undefined
          if (problem !== undefined) {
            return yield* new InvalidDecisionReference({ entryId, problem })
          }
        }
      })

      // A stale verdict names a decision that the checked turn could have
      // upended, written before it, and that is approved and not stale yet,
      // as the log has it now, in this write's transaction (0003, 0008).
      const checkVerdicts = Effect.fnUntraced(function* (
        workstreamId: WorkstreamId,
        checkedTurn: EntrySession,
        verdicts: ReadonlyArray<{ readonly decisionId: EntryId }>
      ) {
        if (verdicts.length === 0) return
        yield* checkReferences(
          workstreamId,
          verdicts.map(({ decisionId }) => decisionId)
        )
        // Every entry a status rests on, read whole: one that cannot be read
        // fails the write rather than being passed over, which could hide a
        // dispute. Evidence and the other kinds are not read.
        const rows = yield* findStatusEntries(workstreamId)
        const entries = (yield* Schema.decodeUnknownEffect(Schema.Array(EntryRow))(rows)).map(
          ({ entry }) => entry
        )
        const states = deriveDecisionStates(entries)
        const written = new Map(entries.map((entry) => [entry.id, entry.session]))
        for (const { decisionId: entryId } of verdicts) {
          const session = written.get(entryId)
          // A turn upends only what came before it.
          if (session?.id === checkedTurn.id && session.turn >= checkedTurn.turn) {
            return yield* new InvalidDecisionReference({
              entryId,
              problem: "not_before_checked_turn"
            })
          }
          const status = states.get(entryId)?.status
          if (status === "approved") continue
          return yield* new InvalidDecisionReference({
            entryId,
            problem: status === "stale" ? "stale" : "not_approved"
          })
        }
      })

      const appendEntry = Effect.fnUntraced(function* (entry: {
        readonly workstreamId: WorkstreamId
        readonly author: Author
        readonly session?: EntrySessionStamp
        readonly body: PersonEntryInput | AgentEntryInput | ManagerEntryInput
      }) {
        const { body } = entry
        if (body.type === "decision") {
          // The write schema is shared by person and session decisions. Entry
          // deliberately accepts older decisions without source trust.
          yield* Schema.decodeEffect(AgentEntryInput)(body)
          yield* checkReferences(entry.workstreamId, body.supersedes)
        }
        if (body.type === "review") yield* checkReferences(entry.workstreamId, body.targets)
        if (body.type === "check") {
          const { checkedTurn } = body
          yield* checkReferences(
            entry.workstreamId,
            body.results.map(({ decisionId }) => decisionId),
            {
              sessionId: checkedTurn.id,
              takes: (turn) => turn <= checkedTurn.turn,
              problem: "outside_checked_turn"
            }
          )
          yield* checkVerdicts(entry.workstreamId, checkedTurn, body.stale ?? [])
        }
        if (body.type === "evidence") {
          const { turn: covered } = body
          // The turn's own decisions, and late ones of an earlier turn (0007).
          yield* checkReferences(entry.workstreamId, body.decisions, {
            sessionId: covered.id,
            takes: (turn) => turn === covered.turn,
            problem: "outside_turn"
          })
          yield* checkReferences(entry.workstreamId, body.lateDecisions, {
            sessionId: covered.id,
            takes: (turn) => turn < covered.turn,
            problem: "outside_turn"
          })
        }
        const now = yield* Clock.currentTimeMillis
        const written: Entry = {
          id: yield* ids.entryId,
          workstreamId: entry.workstreamId,
          author: entry.author,
          ...(entry.session === undefined ? {} : { session: entry.session }),
          createdAt: now,
          body
        }
        const envelope = yield* appendChange({ type: "entry", entry: written }, now)
        // As it was stored: exactly what a reader of the log gets.
        if (envelope.change.type !== "entry") return yield* Effect.die("The log changed the entry")
        const stored = envelope.change.entry
        yield* insertEntry({
          id: stored.id,
          workstreamId: stored.workstreamId,
          cursor: envelope.cursor,
          kind: body.type,
          entry: stored
        })
        yield* events.keepLinks(stored.id, stored.body)
        return { entry: stored, cursor: envelope.cursor }
      })

      const appendOrdinaryEntry = Effect.fnUntraced(function* (
        entry: Parameters<typeof appendEntry>[0] & {
          readonly body: PersonEntryInput | AgentEntryInput
        }
      ) {
        if (entry.body.type === "decision") {
          const message = decisionSourceTrustProblem(entry.body)
          if (message !== undefined) return yield* new InvalidDecisionSourceTrust({ message })
        }
        return yield* appendEntry(entry)
      })

      const listWorkstreams = findWorkstreams(undefined).pipe(
        Effect.flatMap(readableRows("Workstream", WorkstreamRow)),
        Effect.catchTags(storeFailures("WorkstreamStore.listWorkstreams")),
        Effect.withSpan("WorkstreamStore.listWorkstreams")
      )

      const getWorkstream = Effect.fn("WorkstreamStore.getWorkstream")(
        function* (workstreamId: WorkstreamId) {
          const workstream = yield* requireWorkstream(workstreamId)
          const sessions = (yield* findSessions(workstreamId)).map(toAttachment)
          return { workstream, sessions }
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("WorkstreamStore.getWorkstream"))
      )

      const listEntries = Effect.fn("WorkstreamStore.listEntries")(
        function* (workstreamId: WorkstreamId) {
          yield* requireWorkstream(workstreamId)
          const rows = yield* findEntries(workstreamId)
          return (yield* readableRows("Entry", EntryRow)(rows)).map(({ entry }) => entry)
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("WorkstreamStore.listEntries"))
      )

      const findSessionWorkstream = Effect.fn("WorkstreamStore.findSessionWorkstream")(
        function* (sessionId: SessionId) {
          return Option.getOrNull(yield* findSessionWorkstreamRow(sessionId))
        },
        Effect.catchTags(storeFailures("WorkstreamStore.findSessionWorkstream"))
      )

      const lastDetachedAt = Effect.fn("WorkstreamStore.lastDetachedAt")(
        function* (sessionId: SessionId) {
          const found = yield* findDetachment(sessionId)
          return Option.isSome(found) ? found.value.detachedAt : null
        },
        Effect.catchTags(storeFailures("WorkstreamStore.lastDetachedAt"))
      )

      const createWorkstream = (idempotency: Idempotency, input: NewWorkstream) =>
        keyed(
          "CreateWorkstream",
          WrittenWorkstream,
          idempotency,
          Effect.gen(function* () {
            return yield* newWorkstream(
              input,
              input.stage ?? "backlog",
              yield* Clock.currentTimeMillis
            )
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.CreateWorkstream")))

      const updateWorkstream = (idempotency: Idempotency, edit: WorkstreamEdit) =>
        keyed(
          "UpdateWorkstream",
          WrittenWorkstream,
          idempotency,
          Effect.gen(function* () {
            const current = yield* requireWorkstream(edit.workstreamId)
            const now = yield* Clock.currentTimeMillis
            const workstream: Workstream = {
              ...current,
              title: edit.title ?? current.title,
              brief: edit.brief ?? current.brief,
              stage: edit.stage ?? current.stage,
              links: edit.links ?? current.links,
              updatedAt: now
            }
            yield* updateWorkstreamRow(workstream)
            const { cursor } = yield* logWorkstream(workstream, now)
            return { workstream, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.UpdateWorkstream")))

      // A person's review of one of the targets committed after `seenThrough`,
      // read in the write's own transaction: no other write comes between.
      const checkReviewConflict = Effect.fnUntraced(function* (
        workstreamId: WorkstreamId,
        targets: ReadonlyArray<EntryId>,
        seenThrough: number
      ) {
        const rows = yield* findReviewsAfter({ workstreamId, after: seenThrough })
        const reviews = (yield* readableRows("Entry", EntryRow)(rows)).map(({ entry }) => entry)
        const overtaken = new Set<EntryId>()
        for (const { author, body } of reviews) {
          if (author.type !== "person" || body.type !== "review") continue
          for (const id of body.targets) if (targets.includes(id)) overtaken.add(id)
        }
        if (overtaken.size > 0)
          return yield* new ReviewConflict({
            decisionIds: targets.filter((id) => overtaken.has(id))
          })
      })

      // The events a person's dispute or supersede records for the live
      // subscribers of each decision it names (0003). The cursor of the last,
      // or none.
      const tellSubscribers = Effect.fnUntraced(function* (written: Entry) {
        const { id, workstreamId, author, body, createdAt } = written
        let last: number | undefined
        const tell = Effect.fnUntraced(function* (
          decisionId: EntryId,
          event: (decisionId: EntryId) => KnownAgentEvent
        ) {
          const cursor = yield* events.notify(
            decisionTargetKey(decisionId),
            () => event(decisionId),
            createdAt,
            id
          )
          if (cursor !== undefined) last = cursor
        })
        if (body.type === "review" && body.verdict === "dispute") {
          for (const target of body.targets) {
            yield* tell(target, (decisionId) => ({
              type: "decision_disputed",
              workstreamId,
              decisionId,
              author,
              reason: body.text
            }))
          }
        }
        if (body.type === "decision") {
          for (const target of body.supersedes) {
            yield* tell(target, (decisionId) => ({
              type: "decision_superseded",
              workstreamId,
              decisionId,
              author,
              newDecisionId: id,
              choice: body.choice
            }))
          }
        }
        return last
      })

      const writeEntry = (
        idempotency: Idempotency,
        {
          seenThrough,
          tellAgent,
          ...entry
        }: {
          readonly workstreamId: WorkstreamId
          readonly author: Author
          readonly body: PersonEntryInput
          readonly seenThrough?: number
          readonly tellAgent?: boolean
        }
      ) =>
        keyed(
          "WriteEntry",
          WrittenEntry,
          idempotency,
          Effect.gen(function* () {
            yield* requireWorkstream(entry.workstreamId)
            // After the key: a review already written answers with its receipt.
            if (entry.body.type === "review" && seenThrough !== undefined)
              yield* checkReviewConflict(entry.workstreamId, entry.body.targets, seenThrough)
            const written = yield* appendOrdinaryEntry(entry)
            if (tellAgent !== true) return written
            const last = yield* tellSubscribers(written.entry)
            return last === undefined ? written : { ...written, cursor: last }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteEntry")))

      const requireOrdinarySession = Effect.fnUntraced(function* (sessionId: SessionId) {
        if (Option.isSome(yield* findChecker(sessionId))) {
          return yield* new CheckerWriteForbidden({ sessionId })
        }
      })

      const requireSessionWorkstream = Effect.fnUntraced(function* (
        sessionId: SessionId,
        workstreamId: WorkstreamId
      ) {
        const current = yield* findAttachment(sessionId)
        if (Option.isNone(current)) return yield* new SessionNotAttached({ sessionId })
        if (current.value.workstreamId !== workstreamId) {
          return yield* new NotSessionWorkstream({
            sessionId,
            workstreamId,
            current: current.value.workstreamId
          })
        }
      })

      const writeSessionEntry = (key: IdempotencyKey, entry: SessionEntry<AgentEntryInput>) =>
        keyed(
          "WriteSessionEntry",
          WrittenEntry,
          { scope: { session: entry.session.id }, key },
          Effect.gen(function* () {
            yield* requireOrdinarySession(entry.session.id)
            yield* requireSessionWorkstream(entry.session.id, entry.workstreamId)
            const written = yield* appendOrdinaryEntry(authored(entry))
            if (written.entry.body.type !== "decision") return written
            // A closed session follows nothing again.
            if (yield* events.isClosed(entry.session.id)) return written
            // The session follows its own decision's dispute and supersede (0002).
            const { cursor } = yield* events.subscribe(
              entry.session.id,
              {
                type: "decision",
                workstreamId: written.entry.workstreamId,
                decisionId: written.entry.id
              },
              written.entry.author,
              written.entry.createdAt
            )
            return { ...written, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionEntry")))

      // Each decision the check found upended goes stale: every live follower
      // is told (0003), the session whose turn upended it included. The
      // cursor of the last event, or none.
      const tellStale = Effect.fnUntraced(function* ({
        id,
        workstreamId,
        author,
        body,
        createdAt
      }: Entry) {
        if (body.type !== "check") return undefined
        let last: number | undefined
        for (const { decisionId, verdict, reason } of body.stale ?? []) {
          if (verdict !== "upended") continue
          const cursor = yield* events.notify(
            decisionTargetKey(decisionId),
            () => ({
              type: "decision_stale",
              workstreamId,
              decisionId,
              author,
              checkId: id,
              turn: body.checkedTurn,
              reason
            }),
            createdAt,
            id
          )
          if (cursor !== undefined) last = cursor
        }
        return last
      })

      const writeSessionCheck = (key: IdempotencyKey, entry: SessionEntry<CheckEntryInput>) =>
        keyed(
          "WriteSessionCheck",
          WrittenEntry,
          { scope: { session: entry.session.id }, key },
          Effect.gen(function* () {
            const { session, workstreamId } = entry
            if (Option.isNone(yield* findChecker(session.id))) {
              return yield* new SessionNotChecker({ sessionId: session.id })
            }
            yield* requireSessionWorkstream(session.id, workstreamId)
            const written = yield* appendEntry(authored(entry))
            const last = yield* tellStale(written.entry)
            return last === undefined ? written : { ...written, cursor: last }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionCheck")))

      // What the Agent Manager writes of a session's turn names that turn:
      // the session's own, and not one after the turn it is written in.
      const requireSessionTurn = Effect.fnUntraced(function* (
        session: EntrySessionStamp,
        turn: EntrySession
      ) {
        if (turn.id !== session.id || turn.turn > session.turn) {
          return yield* new NotSessionTurn({ sessionId: session.id, turn })
        }
      })

      // An ordinary session's own record, in the workstream it is in now.
      const requireManagerWrite = Effect.fnUntraced(function* (
        entry: SessionEntry<EvidenceEntryInput | PointerEntryInput>
      ) {
        yield* requireOrdinarySession(entry.session.id)
        yield* requireSessionWorkstream(entry.session.id, entry.workstreamId)
        yield* requireSessionTurn(entry.session, entry.body.turn)
      })

      const writeSessionEvidence = (key: IdempotencyKey, entry: SessionEntry<EvidenceEntryInput>) =>
        keyed(
          "WriteSessionEvidence",
          WrittenEntry,
          { scope: { session: entry.session.id }, key },
          Effect.gen(function* () {
            yield* requireManagerWrite(entry)
            return yield* appendEntry(authored(entry))
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionEvidence")))

      const writeSessionPointer = (key: IdempotencyKey, input: SessionEntry<PointerEntryInput>) =>
        keyed(
          "WriteSessionPointer",
          WrittenEntry,
          { scope: { session: input.session.id }, key },
          Effect.gen(function* () {
            // Through the input's schema, as the RPC decodes it, whoever
            // calls: its forge item is read from the target here, never
            // taken from the caller, and everything after uses this body.
            const body = yield* Schema.decodeEffect(PointerEntryInput)(
              yield* Schema.encodeEffect(PointerEntryInput)(input.body)
            )
            const entry = { ...input, body }
            yield* requireManagerWrite(entry)
            // A pointer names no decision.
            const written = yield* appendEntry(authored(entry)).pipe(
              Effect.catchTag("InvalidDecisionReference", Effect.die)
            )
            // A closed session follows nothing again (events-integrations 0007).
            if (yield* events.isClosed(entry.session.id)) return written
            const item = forgeItemRefOf(body.link.target)
            // The input's schema takes only a forge item's address.
            if (item === undefined)
              return yield* Effect.die(new Error("Not a forge item's address"))
            // The session follows what it acted on (0004), from its workstream.
            const followed = yield* events.subscribe(
              entry.session.id,
              { type: "forge_item", workstreamId: written.entry.workstreamId, item },
              written.entry.author,
              written.entry.createdAt
            )
            // Followed already: the entry is the last change.
            return { ...written, cursor: Math.max(written.cursor, followed.cursor) }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionPointer")))

      const attachSession = (
        idempotency: Idempotency,
        sessionId: SessionId,
        workstreamId: WorkstreamId
      ) =>
        keyed(
          "AttachSession",
          WrittenAttachment,
          idempotency,
          Effect.gen(function* () {
            yield* requireWorkstream(workstreamId)
            const current = yield* findAttachment(sessionId)
            if (Option.isSome(current) && current.value.workstreamId === workstreamId) {
              return { attachment: toAttachment(current.value), cursor: current.value.cursor }
            }
            const movedFrom = Option.isSome(current) ? current.value.workstreamId : undefined
            return yield* attach(sessionId, workstreamId, movedFrom, yield* Clock.currentTimeMillis)
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.AttachSession")))

      const detachSession = (idempotency: Idempotency, sessionId: SessionId) =>
        keyed(
          "DetachSession",
          Detached,
          idempotency,
          Effect.gen(function* () {
            const current = yield* findAttachment(sessionId)
            if (Option.isNone(current)) return yield* new SessionNotAttached({ sessionId })
            const change: Change = {
              type: "session_detached",
              sessionId,
              workstreamId: current.value.workstreamId
            }
            const at = yield* Clock.currentTimeMillis
            const { cursor } = yield* appendChange(change, at)
            yield* deleteAttachment(sessionId)
            yield* recordDetachment({ sessionId, at, cursor })
            return { cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.DetachSession")))

      const requireUnattached = Effect.fnUntraced(function* (sessionId: SessionId) {
        const current = yield* findAttachment(sessionId)
        if (Option.isSome(current)) {
          return yield* new SessionAlreadyAttached({
            sessionId,
            workstreamId: current.value.workstreamId
          })
        }
      })

      const createSessionWorkstream = (
        key: IdempotencyKey,
        sessionId: SessionId,
        input: Omit<NewWorkstream, "stage">
      ) =>
        keyed(
          "CreateSessionWorkstream",
          StartedSession,
          { scope: { session: sessionId }, key },
          Effect.gen(function* () {
            yield* requireOrdinarySession(sessionId)
            yield* requireUnattached(sessionId)
            const now = yield* Clock.currentTimeMillis
            const { workstream } = yield* newWorkstream(input, "active", now)
            const { attachment, cursor } = yield* attach(sessionId, workstream.id, undefined, now)
            return { workstream, attachment, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.CreateSessionWorkstream")))

      const attachStartedSession = (
        key: IdempotencyKey,
        sessionId: SessionId,
        workstreamId: WorkstreamId,
        role?: "checker"
      ) =>
        keyed(
          "AttachStartedSession",
          StartedSession,
          { scope: { session: sessionId }, key },
          Effect.gen(function* () {
            const current = yield* requireWorkstream(workstreamId)
            yield* requireUnattached(sessionId)
            const now = yield* Clock.currentTimeMillis
            if (role === "checker") {
              yield* declareChecker(sessionId)
              // A checker is never a subscriber (events-integrations 0003): what
              // it followed before it was one ends here.
              yield* events.endAllOf(sessionId, "checker", now)
            }
            const attached = yield* attach(sessionId, workstreamId, undefined, now)
            // From the backlog or from done (0013). A stage this build does
            // not know is left as it is.
            if (current.stage !== "backlog" && current.stage !== "done") {
              return { workstream: current, ...attached }
            }
            const workstream: Workstream = { ...current, stage: "active", updatedAt: now }
            yield* updateWorkstreamRow(workstream)
            const { cursor } = yield* logWorkstream(workstream, now)
            return { workstream, attachment: attached.attachment, cursor }
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.AttachStartedSession")))

      return WorkstreamStore.of({
        listWorkstreams,
        getWorkstream,
        listEntries,
        findSessionWorkstream,
        lastDetachedAt,
        createWorkstream,
        updateWorkstream,
        writeEntry,
        writeSessionEntry,
        writeSessionCheck,
        writeSessionEvidence,
        writeSessionPointer,
        attachSession,
        detachSession,
        createSessionWorkstream,
        attachStartedSession
      })
    })
  )
}
