import {
  AgentEntryInput,
  Attachment,
  type Author,
  type Change,
  ChangeCursor,
  CheckerWriteForbidden,
  type CheckEntryInput,
  decisionSourceTrustProblem,
  type DecisionEvent,
  deriveDecisionStates,
  type DisplayName,
  type EnablementId,
  type EnablementMismatch,
  Entry,
  EntryId,
  EntrySession,
  type EntrySessionStamp,
  type EvidenceEntryInput,
  forgeItemRefOf,
  type IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  type KnownWorkstreamStage,
  type KnownPointerAction,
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
  type SessionNotOnMachine,
  StoreError,
  TurnEvidenceExists,
  Workstream,
  WorkstreamId,
  WorkstreamNotFound,
  ForgeItemNotRecognised,
  type JiraSites as JiraSitesSet,
  recogniseLinksAt,
  WorkflowActionNotOnItem,
  type WorkflowId,
  type WorkflowNotFound,
  type WorkflowPointerBody,
  WorkflowPointerInput
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ChangeFeed } from "./ChangeFeed.ts"
import { makeAppendChange } from "./ChangeLog.ts"
import { makeEventRows } from "./EventRows.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { JiraSites } from "./JiraSites.ts"
import {
  type Idempotency,
  makeWrites,
  type ManagerWrite,
  resolveAuthor,
  type WriteAuthor
} from "./Keyed.ts"
import { makeSessionMachines, OwningMachine } from "./SessionMachines.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"
import { makeWorkflowRows } from "./WorkflowRows.ts"

export type { Idempotency, KeyScope, ManagerWrite } from "./Keyed.ts"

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

/**
 * The pointer actions whose item the session follows: what it opened or
 * commented on (evidence-pointers-jira 0004), so replies reach it.
 */
const followedActions: ReadonlySet<KnownPointerAction> = new Set([
  "pull_request_opened",
  "issue_opened",
  "commented"
])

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
export const WorkstreamRow = Schema.Struct({ ...Workstream.fields, links: StoredLinks })

const StoredEntry = Schema.fromJsonString(Entry)
const EntryRow = Schema.Struct({ id: EntryId, entry: StoredEntry })

const AttachmentRow = Schema.Struct({ ...Attachment.fields, cursor: ChangeCursor })
type AttachmentRow = typeof AttachmentRow.Type

const toAttachment = ({
  sessionId,
  workstreamId,
  attachedAt,
  machineId
}: AttachmentRow): Attachment => ({
  sessionId,
  workstreamId,
  attachedAt,
  ...(machineId === undefined ? {} : { machineId })
})

export const workstreamColumns = (sql: SqlClient.SqlClient) => sql`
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
     * transaction (events-integrations 0003); with or without it, one for
     * each enabled workflow that follows the workstream for such an event
     * (workflows 0009). The cursor is the last change's.
     */
    writeEntry(
      idempotency: Idempotency,
      entry: {
        readonly workstreamId: WorkstreamId
        readonly author: WriteAuthor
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
      from: ManagerWrite,
      entry: SessionEntry<AgentEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | CheckerWriteForbidden
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidDecisionReference
      | InvalidDecisionSourceTrust
      | SessionNotOnMachine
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
      from: ManagerWrite,
      entry: SessionEntry<CheckEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | SessionNotChecker
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidDecisionReference
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * The evidence of a turn of an ordinary session, written by the Agent
     * Manager in its name, to the workstream the session is in now (0002).
     * Its turn is the session's, not after the stamp's, and has no other
     * evidence; its decisions are every one the session wrote in that
     * workstream in that turn, and its late ones the session's of earlier
     * turns, which no evidence lists yet.
     */
    writeSessionEvidence(
      from: ManagerWrite,
      entry: SessionEntry<EvidenceEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | CheckerWriteForbidden
      | SessionNotAttached
      | NotSessionWorkstream
      | NotSessionTurn
      | TurnEvidenceExists
      | InvalidDecisionReference
      | SessionNotOnMachine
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
      from: ManagerWrite,
      entry: SessionEntry<PointerEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | CheckerWriteForbidden
      | ForgeItemNotRecognised
      | SessionNotAttached
      | NotSessionWorkstream
      | NotSessionTurn
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * What a run of an enabled workflow wrote outside, by the workflow
     * (workflows 0005, 0010), to the workstream the run is for. Its key is in
     * the enablement's scope, whose Agent Manager and workflow the run's must
     * be: an enablement not seen before is theirs from then on.
     */
    writeWorkflowPointer(
      from: ManagerWrite,
      input: {
        readonly enablementId: EnablementId
        readonly workflowId: WorkflowId
        readonly version: number
        readonly workstreamId: WorkstreamId
        readonly body: WorkflowPointerInput
      }
    ): Effect.Effect<
      WrittenEntry,
      | EnablementMismatch
      | ForgeItemNotRecognised
      | WorkflowActionNotOnItem
      | WorkflowNotFound
      | WorkstreamNotFound
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * Attaches a session, or moves it, leaving every stage as it is. In that
     * workstream already, it changes nothing, and answers with the cursor that
     * attached it. One that no machine has yet is the member's machine's.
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
      from: ManagerWrite,
      sessionId: SessionId,
      input: Omit<NewWorkstream, "stage">
    ): Effect.Effect<
      StartedSession,
      | CheckerWriteForbidden
      | SessionAlreadyAttached
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
    /**
     * Attaches a session that is starting now, and is in no workstream. A
     * workstream in the backlog or done becomes active. Its key is in the
     * session's scope. A checker declaration survives moves and detachment.
     */
    attachStartedSession(
      from: ManagerWrite,
      sessionId: SessionId,
      workstreamId: WorkstreamId,
      role?: "checker"
    ): Effect.Effect<
      StartedSession,
      | WorkstreamNotFound
      | SessionAlreadyAttached
      | SessionNotOnMachine
      | IdempotencyKeyReused
      | StoreError
    >
  }
>()("kunkodo/workstream-coordinator/WorkstreamStore") {
  static readonly layer = Layer.effect(
    WorkstreamStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const feed = yield* ChangeFeed
      const ids = yield* IdGenerator
      // Links are recognised at their write with the Jira sites known then
      // (evidence-pointers-jira 0013); what was written stays as it was.
      const jiraSites = yield* JiraSites
      const { keyed, keyedForSession, keyedForEnablement } = makeWrites(
        "WorkstreamStore",
        sql,
        feed
      )
      const sessionMachines = makeSessionMachines(sql)
      const appendChange = makeAppendChange(sql)
      const events = makeEventRows(sql, appendChange, ids)
      const { requireVersion, requireEnablement, saveEnablement } = makeWorkflowRows(sql)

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
      // order, each with the kind it was indexed as. A row that cannot be
      // read fails the read.
      const findStatusEntries = SqlSchema.findAll({
        Request: WorkstreamId,
        Result: Schema.Struct({ id: EntryId, kind: Schema.String, entry: StoredEntry }),
        execute: (workstreamId) =>
          sql`
            SELECT id, kind, entry_json AS entry FROM entries
            WHERE workstream_id = ${workstreamId} AND kind IN ('decision', 'review', 'check')
            ORDER BY cursor
          `
      })

      // The decisions of a workstream and the session and turn each was
      // written in. A row that cannot be read fails the read.
      const findDecisionTurns = SqlSchema.findAll({
        Request: WorkstreamId,
        Result: Schema.Struct({
          id: EntryId,
          entry: Schema.fromJsonString(Schema.Struct({ session: Schema.optionalKey(EntrySession) }))
        }),
        execute: (workstreamId) =>
          sql`
            SELECT id, entry_json AS entry FROM entries
            WHERE workstream_id = ${workstreamId} AND kind = 'decision'
            ORDER BY cursor
          `
      })

      const findTurnEvidence = SqlSchema.findOneOption({
        Request: EntrySession,
        Result: Schema.Struct({ entryId: EntryId }),
        execute: ({ id, turn }) =>
          sql`
            SELECT entry_id AS "entryId" FROM evidence_turns
            WHERE session_id = ${id} AND turn = ${turn}
          `
      })

      const findEvidenced = SqlSchema.findAll({
        Request: Schema.NonEmptyArray(EntryId),
        Result: Schema.Struct({ decisionId: EntryId }),
        execute: (decisionIds) =>
          sql`
            SELECT decision_id AS "decisionId" FROM evidenced_decisions
            WHERE decision_id IN ${sql.in(decisionIds)}
          `
      })

      const insertTurnEvidence = SqlSchema.void({
        Request: Schema.Struct({ turn: EntrySession, entryId: EntryId }),
        execute: ({ turn, entryId }) =>
          sql`
            INSERT INTO evidence_turns (session_id, turn, entry_id)
            VALUES (${turn.id}, ${turn.turn}, ${entryId})
          `
      })

      const insertEvidenced = SqlSchema.void({
        Request: Schema.Struct({ decisionId: EntryId, entryId: EntryId }),
        execute: ({ decisionId, entryId }) =>
          sql`
            INSERT INTO evidenced_decisions (decision_id, entry_id)
            VALUES (${decisionId}, ${entryId})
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
        session_id AS "sessionId", workstream_id AS "workstreamId", attached_at AS "attachedAt",
        cursor, machine_id AS "owner"
      `
      const ReadAttachment = Schema.Struct({ ...AttachmentRow.fields, owner: OwningMachine })
      const attachmentRow = ({ owner, ...row }: typeof ReadAttachment.Type): AttachmentRow =>
        owner === null ? row : { ...row, machineId: owner }

      const findAttachmentRow = SqlSchema.findOneOption({
        Request: SessionId,
        Result: ReadAttachment,
        execute: (sessionId) => sql`
          SELECT ${attachmentColumns} FROM session_attachments
          LEFT JOIN session_machines USING (session_id) WHERE session_id = ${sessionId}
        `
      })
      const findAttachment = (sessionId: SessionId) =>
        findAttachmentRow(sessionId).pipe(Effect.map(Option.map(attachmentRow)))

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
        Result: ReadAttachment,
        execute: (workstreamId) =>
          sql`
            SELECT ${attachmentColumns} FROM session_attachments
            LEFT JOIN session_machines USING (session_id)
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
        const sites = yield* jiraSites.current
        const workstream: Workstream = {
          id: yield* ids.workstreamId,
          title: input.title,
          brief: input.brief ?? "",
          stage,
          links: recogniseLinksAt(input.links ?? [], sites),
          createdAt: now,
          updatedAt: now
        }
        yield* insertWorkstream(workstream)
        yield* events.keepWorkstreamLinks(workstream, now)
        const { cursor } = yield* logWorkstream(workstream, now)
        return { workstream, cursor }
      })

      const attach = Effect.fnUntraced(function* (
        sessionId: SessionId,
        workstreamId: WorkstreamId,
        movedFrom: WorkstreamId | undefined,
        now: number
      ) {
        const owner = yield* sessionMachines.owner(sessionId)
        const attachment: Attachment = {
          sessionId,
          workstreamId,
          attachedAt: now,
          ...(owner === undefined ? {} : { machineId: owner })
        }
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
        // Every entry a status rests on, read whole: one that cannot be read,
        // or whose body is not the kind it was written as, fails the write
        // rather than being passed over, which could hide a dispute. Values
        // open on read, such as a verdict a later version adds, are kept.
        // Evidence and the other kinds are not read.
        const entries: Array<Entry> = []
        for (const { id, kind, entry } of yield* findStatusEntries(workstreamId)) {
          if (entry.body.type !== kind) {
            yield* Effect.logError(`Entry ${id}, written as a ${kind}, no longer reads as one`)
            return yield* new StoreError({
              message: "WorkstreamStore.WriteSessionCheck: an entry does not match its kind"
            })
          }
          entries.push(entry)
        }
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

      /**
       * Appends an entry. Its links are recognised, and the items it links
       * kept, with one reading of the Jira sites: the caller's, when it read
       * them for the same write.
       */
      const appendEntry = Effect.fnUntraced(function* (
        entry: {
          readonly workstreamId: WorkstreamId
          readonly author: Author
          readonly session?: EntrySessionStamp
          readonly body:
            | PersonEntryInput
            | AgentEntryInput
            | ManagerEntryInput
            | WorkflowPointerBody
        },
        given?: JiraSitesSet
      ) {
        const sites = given ?? (yield* jiraSites.current)
        let { body } = entry
        if (body.type === "decision") {
          // The write schema is shared by person and session decisions. Entry
          // deliberately accepts older decisions without source trust. Through
          // it as the RPC decodes it, whoever calls: each link's forge item is
          // read from its target here, and the stored body is this one.
          const decision = yield* Schema.decodeEffect(AgentEntryInput)(
            yield* Schema.encodeEffect(AgentEntryInput)(body)
          )
          if (decision.type !== "decision")
            return yield* Effect.die("A decision decoded as another kind")
          body = { ...decision, links: recogniseLinksAt(decision.links, sites) }
          yield* checkReferences(entry.workstreamId, decision.supersedes)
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
        yield* events.keepLinks(stored)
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
          const sessions = (yield* findSessions(workstreamId)).map((row) =>
            toAttachment(attachmentRow(row))
          )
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
            const sites = yield* jiraSites.current
            const workstream: Workstream = {
              ...current,
              title: edit.title ?? current.title,
              brief: edit.brief ?? current.brief,
              stage: edit.stage ?? current.stage,
              links: edit.links === undefined ? current.links : recogniseLinksAt(edit.links, sites),
              updatedAt: now
            }
            yield* updateWorkstreamRow(workstream)
            if (edit.links !== undefined) yield* events.keepWorkstreamLinks(workstream, now)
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
      // subscribers of each decision it names (0003): the sessions, when the
      // engineer has them told, and the enabled workflows. The cursor of the
      // last, or none.
      const tellSubscribers = Effect.fnUntraced(function* (written: Entry, sessions: boolean) {
        const { id, workstreamId, author, body, createdAt } = written
        const happened: ReadonlyArray<DecisionEvent> =
          body.type === "review" && body.verdict === "dispute"
            ? body.targets.map((decisionId) => ({
                type: "decision_disputed",
                workstreamId,
                decisionId,
                author,
                reason: body.text
              }))
            : body.type === "decision"
              ? body.supersedes.map((decisionId) => ({
                  type: "decision_superseded",
                  workstreamId,
                  decisionId,
                  author,
                  newDecisionId: id,
                  choice: body.choice
                }))
              : []
        let last: number | undefined
        for (const event of happened) {
          last = (yield* events.notify(event, createdAt, { sourceEntryId: id, sessions })) ?? last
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
          readonly author: WriteAuthor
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
            const written = yield* appendOrdinaryEntry({
              ...entry,
              author: yield* resolveAuthor(entry.author)
            })
            const last = yield* tellSubscribers(written.entry, tellAgent === true)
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

      const writeSessionEntry = (from: ManagerWrite, entry: SessionEntry<AgentEntryInput>) =>
        keyedForSession(
          "WriteSessionEntry",
          WrittenEntry,
          from,
          entry.session.id,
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
      // is told (0003), the session whose turn upended it included, and so is
      // each enabled workflow that follows the workstream for it. The cursor
      // of the last event, or none.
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
          const event = {
            type: "decision_stale",
            workstreamId,
            decisionId,
            author,
            checkId: id,
            turn: body.checkedTurn,
            reason
          } as const
          const told = { sourceEntryId: id, sessions: true }
          last = (yield* events.notify(event, createdAt, told)) ?? last
        }
        return last
      })

      const writeSessionCheck = (from: ManagerWrite, entry: SessionEntry<CheckEntryInput>) =>
        keyedForSession(
          "WriteSessionCheck",
          WrittenEntry,
          from,
          entry.session.id,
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

      // One evidence entry for a session's turn, and each decision in one at
      // most, as the log has it now, in this write's transaction (0007).
      const checkEvidence = Effect.fnUntraced(function* (
        workstreamId: WorkstreamId,
        body: EvidenceEntryInput
      ) {
        const { turn: covered } = body
        const existing = yield* findTurnEvidence(covered)
        if (Option.isSome(existing)) {
          return yield* new TurnEvidenceExists({ turn: covered, entryId: existing.value.entryId })
        }
        // The turn's own decisions are of exactly that turn, and late ones of
        // an earlier one.
        yield* checkReferences(workstreamId, body.decisions, {
          sessionId: covered.id,
          takes: (turn) => turn === covered.turn,
          problem: "outside_turn"
        })
        yield* checkReferences(workstreamId, body.lateDecisions, {
          sessionId: covered.id,
          takes: (turn) => turn < covered.turn,
          problem: "outside_turn"
        })
        // And every one of the turn's: none is left without evidence.
        const listed = new Set<EntryId>(body.decisions)
        for (const { id, entry } of yield* findDecisionTurns(workstreamId)) {
          if (entry.session?.id !== covered.id || entry.session.turn !== covered.turn) continue
          if (!listed.has(id)) {
            return yield* new InvalidDecisionReference({ entryId: id, problem: "unlisted" })
          }
        }
        const [first, ...rest] = [...body.decisions, ...body.lateDecisions]
        if (first === undefined) return
        const [evidenced] = yield* findEvidenced([first, ...rest])
        if (evidenced !== undefined) {
          return yield* new InvalidDecisionReference({
            entryId: evidenced.decisionId,
            problem: "already_evidenced"
          })
        }
      })

      const writeSessionEvidence = (from: ManagerWrite, entry: SessionEntry<EvidenceEntryInput>) =>
        keyedForSession(
          "WriteSessionEvidence",
          WrittenEntry,
          from,
          entry.session.id,
          Effect.gen(function* () {
            yield* requireManagerWrite(entry)
            yield* checkEvidence(entry.workstreamId, entry.body)
            const written = yield* appendEntry(authored(entry))
            const entryId = written.entry.id
            yield* insertTurnEvidence({ turn: entry.body.turn, entryId })
            for (const decisionId of [...entry.body.decisions, ...entry.body.lateDecisions]) {
              yield* insertEvidenced({ decisionId, entryId })
            }
            return written
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionEvidence")))

      // The link as it is kept, and its item: read again with the Jira
      // sites, once for the whole write (evidence-pointers-jira 0013), so
      // that the item kept, followed and polled is one, or the write is
      // refused.
      const recogniseItem = Effect.fnUntraced(function* (given: Link, sites: JiraSitesSet) {
        const [link] = recogniseLinksAt([given], sites)
        const item = forgeItemRefOf(given.target, sites)
        if (link?.forge === undefined || item === undefined || item.kind !== link.kind) {
          return yield* new ForgeItemNotRecognised({ url: given.target })
        }
        return { link, item }
      })

      const writeSessionPointer = (from: ManagerWrite, input: SessionEntry<PointerEntryInput>) =>
        keyedForSession(
          "WriteSessionPointer",
          WrittenEntry,
          from,
          input.session.id,
          Effect.gen(function* () {
            // Through the input's schema, as the RPC decodes it, whoever
            // calls: its forge item is read from the target here, never
            // taken from the caller, and everything after uses this body.
            const decoded = yield* Schema.decodeEffect(PointerEntryInput)(
              yield* Schema.encodeEffect(PointerEntryInput)(input.body)
            )
            const sites = yield* jiraSites.current
            const { link, item } = yield* recogniseItem(decoded.link, sites)
            const body = { ...decoded, link }
            const entry = { ...input, body }
            yield* requireManagerWrite(entry)
            // A pointer names no decision.
            const written = yield* appendEntry(authored(entry), sites).pipe(
              Effect.catchTag("InvalidDecisionReference", Effect.die)
            )
            // The session follows an item it opened or commented on (0004),
            // so replies reach it; a push or a merge is recorded, and its
            // item polled, without following it (0007).
            if (!followedActions.has(body.action)) return written
            // A closed session follows nothing again (team-coordinator 0018).
            if (yield* events.isClosed(entry.session.id)) return written
            // From its workstream.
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

      const writeWorkflowPointer = (
        from: ManagerWrite,
        {
          enablementId,
          workflowId,
          version,
          workstreamId,
          body
        }: {
          readonly enablementId: EnablementId
          readonly workflowId: WorkflowId
          readonly version: number
          readonly workstreamId: WorkstreamId
          readonly body: WorkflowPointerInput
        }
      ) =>
        keyedForEnablement(
          "WriteWorkflowPointer",
          WrittenEntry,
          from,
          { enablementId, managerId: body.run.managerId },
          Effect.gen(function* () {
            yield* requireWorkstream(workstreamId)
            const stored = yield* requireVersion(workflowId, version)
            if (stored.body.type !== "data") {
              return yield* Effect.die("A version this Coordinator never writes")
            }
            const { name } = stored.body.definition
            // Through the input's schema, as `writeSessionPointer` does.
            const { run, action, link } = yield* Schema.decodeEffect(WorkflowPointerInput)(
              yield* Schema.encodeEffect(WorkflowPointerInput)(body)
            )
            const sites = yield* jiraSites.current
            const recognised = yield* recogniseItem(link, sites)
            // A comment is made on any of them; a transition only at a Jira
            // site, and labels and a state are only a forge's (0005).
            const jira = recognised.item.forge.provider === "jira"
            if (action.type !== "commented" && (action.type === "transitioned") !== jira) {
              return yield* new WorkflowActionNotOnItem({
                action: action.type,
                url: recognised.item.url
              })
            }
            // Live, disabled or following nothing, it is that Agent Manager's
            // and of that workflow; saved, so that one seen first here, as one
            // started by hand is, stays so.
            const { managerId } = run
            yield* saveEnablement(
              yield* requireEnablement(from.machine, { managerId, enablementId, workflowId })
            )
            // It names no decision, and nobody follows its item for it.
            return yield* appendEntry(
              {
                workstreamId,
                author: { type: "workflow", name },
                body: {
                  type: "workflow_pointer",
                  workflow: { id: workflowId, name, version },
                  run,
                  action,
                  link: recognised.link
                }
              },
              sites
            ).pipe(Effect.catchTag("InvalidDecisionReference", Effect.die))
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteWorkflowPointer")))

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
            // The app can be the first to name a session of its machine's.
            yield* sessionMachines.claim(sessionId, idempotency.machine)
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
        from: ManagerWrite,
        sessionId: SessionId,
        input: Omit<NewWorkstream, "stage">
      ) =>
        keyedForSession(
          "CreateSessionWorkstream",
          StartedSession,
          from,
          sessionId,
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
        from: ManagerWrite,
        sessionId: SessionId,
        workstreamId: WorkstreamId,
        role?: "checker"
      ) =>
        keyedForSession(
          "AttachStartedSession",
          StartedSession,
          from,
          sessionId,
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
        writeWorkflowPointer,
        attachSession,
        detachSession,
        createSessionWorkstream,
        attachStartedSession
      })
    })
  )
}
