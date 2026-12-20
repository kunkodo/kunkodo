import {
  AgentEntryInput,
  Attachment,
  type Author,
  type Change,
  ChangeCursor,
  CheckerWriteForbidden,
  type CheckEntryInput,
  decisionSourceTrustProblem,
  type DisplayName,
  Entry,
  EntryId,
  EntrySession,
  type IdempotencyKey,
  IdempotencyKeyReused,
  InvalidDecisionReference,
  InvalidDecisionSourceTrust,
  InvalidReportReference,
  type KnownWorkstreamStage,
  Link,
  NotSessionWorkstream,
  type PersonEntryInput,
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
import { makeAppendChange, ownTransaction } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

/**
 * Where an idempotency key belongs: the engineer's writes, through the client
 * group, or those made for one session, through the Agent Manager's.
 */
export type KeyScope = { readonly client: true } | { readonly session: SessionId }

export interface Idempotency {
  readonly scope: KeyScope
  readonly key: IdempotencyKey
}

const scopeName = (scope: KeyScope) => ("session" in scope ? `session:${scope.session}` : "client")

type AgentName = typeof DisplayName.Type

interface SessionEntry<Body> {
  readonly session: EntrySession
  readonly agent: AgentName
  readonly workstreamId: WorkstreamId
  readonly body: Body
}

const authored = <Body extends AgentEntryInput | CheckEntryInput>({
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
     * written answers as the first call did, before that check.
     */
    writeEntry(
      idempotency: Idempotency,
      entry: {
        readonly workstreamId: WorkstreamId
        readonly author: Author
        readonly body: PersonEntryInput
        readonly seenThrough?: number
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
     * which must be the one it names. Its key is in the session's scope.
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
    /** A check from a session the Agent Manager declared a checker at startup. */
    writeSessionCheck(
      key: IdempotencyKey,
      entry: SessionEntry<CheckEntryInput>
    ): Effect.Effect<
      WrittenEntry,
      | SessionNotChecker
      | SessionNotAttached
      | NotSessionWorkstream
      | InvalidReportReference
      | InvalidDecisionReference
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
      const committed = ownTransaction(sql)
      const appendChange = makeAppendChange(sql)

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

      const findKey = SqlSchema.findOneOption({
        Request: Schema.Struct({ scope: Schema.String, key: Schema.String }),
        Result: Schema.Struct({ operation: Schema.String, response: Schema.String }),
        execute: ({ scope, key }) =>
          sql`
            SELECT operation, response_json AS response FROM idempotency_keys
            WHERE scope = ${scope} AND idempotency_key = ${key}
          `
      })

      const insertKey = SqlSchema.void({
        Request: Schema.Struct({
          scope: Schema.String,
          key: Schema.String,
          operation: Schema.String,
          response: Schema.String
        }),
        execute: ({ scope, key, operation, response }) =>
          sql`
            INSERT INTO idempotency_keys (scope, idempotency_key, operation, response_json)
            VALUES (${scope}, ${key}, ${operation}, ${response})
          `
      })

      /**
       * Runs a write once per key: in its own transaction, with the log
       * locked, and wakes the feed once it is committed. A retry decodes what
       * the first call answered.
       */
      const keyed = <A, I, E, R>(
        operation: string,
        response: Schema.Codec<A, I>,
        { scope, key }: Idempotency,
        write: Effect.Effect<A, E, R>
      ) => {
        const json = Schema.fromJsonString(response)
        const scoped = { scope: scopeName(scope), key }
        return Effect.gen(function* () {
          // Registered first, so that a retry wakes the feed too: should the
          // first call's wake have been lost, a subscriber still reads on.
          // It runs only once the transaction has committed, even if
          // releasing the connection then fails.
          yield* sql.afterCommit(feed.wake)
          const found = yield* findKey(scoped)
          if (Option.isSome(found)) {
            if (found.value.operation !== operation) {
              return yield* new IdempotencyKeyReused({ operation: found.value.operation })
            }
            return yield* Schema.decodeEffect(json)(found.value.response)
          }
          const value = yield* write
          yield* insertKey({
            ...scoped,
            operation,
            response: yield* Schema.encodeEffect(json)(value)
          })
          return value
        }).pipe(committed, Effect.uninterruptible, Effect.withSpan(`WorkstreamStore.${operation}`))
      }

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

      // A decision of this workstream, already in the log, for each id.
      const checkReferences = Effect.fnUntraced(function* (
        workstreamId: WorkstreamId,
        entryIds: ReadonlyArray<EntryId>,
        checkedTurn?: EntrySession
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
                  : checkedTurn !== undefined &&
                      (row.entry.session?.id !== checkedTurn.id ||
                        row.entry.session.turn > checkedTurn.turn)
                    ? "outside_checked_turn"
                    : undefined
          if (problem !== undefined) {
            return yield* new InvalidDecisionReference({ entryId, problem })
          }
        }
      })

      const checkReport = Effect.fnUntraced(function* (
        workstreamId: WorkstreamId,
        entryId: EntryId
      ) {
        const [row] = yield* findReferences([entryId])
        const problem =
          row === undefined
            ? "missing"
            : row.kind !== "report"
              ? "not_a_report"
              : row.workstreamId !== workstreamId
                ? "other_workstream"
                : undefined
        if (problem !== undefined) {
          return yield* new InvalidReportReference({ entryId, problem })
        }
      })

      const appendEntry = Effect.fnUntraced(function* (entry: {
        readonly workstreamId: WorkstreamId
        readonly author: Author
        readonly session?: EntrySession
        readonly body: PersonEntryInput | AgentEntryInput | CheckEntryInput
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
          yield* checkReferences(
            entry.workstreamId,
            body.results.map(({ decisionId }) => decisionId),
            "checkedTurn" in body ? body.checkedTurn : undefined
          )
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

      const writeEntry = (
        idempotency: Idempotency,
        {
          seenThrough,
          ...entry
        }: {
          readonly workstreamId: WorkstreamId
          readonly author: Author
          readonly body: PersonEntryInput
          readonly seenThrough?: number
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
            return yield* appendOrdinaryEntry(entry)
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
            return yield* appendOrdinaryEntry(authored(entry))
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionEntry")))

      const writeSessionCheck = (key: IdempotencyKey, entry: SessionEntry<CheckEntryInput>) =>
        keyed(
          "WriteSessionCheck",
          WrittenEntry,
          { scope: { session: entry.session.id }, key },
          Effect.gen(function* () {
            const { session, workstreamId, body } = entry
            if (Option.isNone(yield* findChecker(session.id))) {
              return yield* new SessionNotChecker({ sessionId: session.id })
            }
            yield* requireSessionWorkstream(session.id, workstreamId)
            if ("reportId" in body) yield* checkReport(workstreamId, body.reportId)
            return yield* appendEntry(authored(entry))
          })
        ).pipe(Effect.catchTags(storeFailures("WorkstreamStore.WriteSessionCheck")))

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
            if (role === "checker") yield* declareChecker(sessionId)
            const now = yield* Clock.currentTimeMillis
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
        attachSession,
        detachSession,
        createSessionWorkstream,
        attachStartedSession
      })
    })
  )
}
