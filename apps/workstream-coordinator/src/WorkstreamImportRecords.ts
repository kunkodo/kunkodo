import {
  type Author,
  ChangeCursor,
  Entry,
  EntryId,
  type MemberId,
  maxTranscriptUpdateBytes,
  SessionId,
  SessionUpdate,
  type TransferRecord,
  Workflow,
  WorkflowId,
  workflowNameKey,
  WorkflowVersion,
  WorkflowVersionNumber,
  Workstream,
  WorkstreamId,
  WorkstreamTransferRefused
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import { isDeepStrictEqual } from "node:util"
import { makeAppendChange } from "./ChangeLog.ts"
import { makeEventRows } from "./EventRows.ts"
import type { IdGenerator } from "./IdGenerator.ts"
import { makeSessionMachines, type OwningMachine } from "./SessionMachines.ts"
import type { TranscriptStore } from "./TranscriptStore.ts"
import { StoredWorkflowVersion } from "./WorkflowRows.ts"
import { WorkstreamRow } from "./WorkstreamStore.ts"

const conflict = () => new WorkstreamTransferRefused({ reason: "record_conflict" })
const invalid = () => new WorkstreamTransferRefused({ reason: "invalid_page" })

export const makeImportRecords = (
  sql: SqlClient.SqlClient,
  ids: typeof IdGenerator.Service,
  transcripts: Pick<typeof TranscriptStore.Service, "wake">
) => {
  const appendChange = makeAppendChange(sql)
  const events = makeEventRows(sql, appendChange, ids)
  const owners = makeSessionMachines(sql)
  const requireSession = (machine: OwningMachine, sessionId: SessionId) =>
    owners
      .require(machine, sessionId)
      .pipe(
        Effect.catchTag("SessionNotOnMachine", () =>
          Effect.fail(new WorkstreamTransferRefused({ reason: "session_not_on_machine" }))
        )
      )

  const findWorkstream = SqlSchema.findOneOption({
    Request: WorkstreamId,
    Result: Schema.Struct({ id: WorkstreamId }),
    execute: (id) => sql`SELECT id FROM workstreams WHERE id = ${id}`
  })
  const insertWorkstream = SqlSchema.void({
    Request: WorkstreamRow,
    execute: (row) => sql`
      INSERT INTO workstreams (id, title, brief, stage, links_json, created_at, updated_at)
      VALUES (${row.id}, ${row.title}, ${row.brief}, ${row.stage}, ${row.links},
              ${row.createdAt}, ${row.updatedAt})
    `
  })
  const findEntry = SqlSchema.findOneOption({
    Request: EntryId,
    Result: Schema.Struct({ id: EntryId, workstreamId: WorkstreamId }),
    execute: (id) => sql`SELECT id, workstream_id AS "workstreamId" FROM entries WHERE id = ${id}`
  })
  const insertEntry = SqlSchema.void({
    Request: Schema.Struct({
      id: EntryId,
      workstreamId: WorkstreamId,
      cursor: ChangeCursor,
      kind: Schema.String,
      entry: Schema.fromJsonString(Entry)
    }),
    execute: ({ id, workstreamId, cursor, kind, entry }) => sql`
      INSERT INTO entries (id, workstream_id, kind, cursor, entry_json)
      VALUES (${id}, ${workstreamId}, ${kind}, ${cursor}, ${entry})
    `
  })
  const findAttachment = SqlSchema.findOneOption({
    Request: SessionId,
    Result: Schema.Struct({ workstreamId: WorkstreamId, title: Schema.String }),
    execute: (id) => sql`
      SELECT w.id AS "workstreamId", w.title
      FROM session_attachments a JOIN workstreams w ON w.id = a.workstream_id
      WHERE a.session_id = ${id}
    `
  })
  const transcriptHead = SqlSchema.findOne({
    Request: SessionId,
    Result: Schema.Struct({ cursor: Schema.Natural }),
    execute: (id) => sql`
      SELECT COALESCE(MAX(cursor), 0) AS cursor FROM transcript_updates WHERE session_id = ${id}
    `
  })
  const head = (id: SessionId) =>
    transcriptHead(id).pipe(Effect.catchTag("NoSuchElementError", Effect.die))
  const workflowColumns = sql`
    id, name, latest_version AS "latestVersion", created_at AS "createdAt", updated_at AS "updatedAt"
  `
  const findWorkflow = SqlSchema.findOneOption({
    Request: WorkflowId,
    Result: Workflow,
    execute: (id) => sql`SELECT ${workflowColumns} FROM workflows WHERE id = ${id}`
  })
  const findWorkflowByName = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Workflow,
    execute: (name) => sql`SELECT ${workflowColumns} FROM workflows WHERE name_key = ${name}`
  })
  const findVersion = SqlSchema.findOneOption({
    Request: Schema.Struct({ workflowId: WorkflowId, version: WorkflowVersionNumber }),
    Result: Schema.Struct({ value: StoredWorkflowVersion }),
    execute: ({ workflowId, version }) => sql`
      SELECT version_json AS value FROM workflow_versions
      WHERE workflow_id = ${workflowId} AND version = ${version}
    `
  })

  const create = Effect.fnUntraced(function* (workstream: Workstream, now: number) {
    if (Option.isSome(yield* findWorkstream(workstream.id)))
      return yield* new WorkstreamTransferRefused({ reason: "workstream_exists" })
    yield* insertWorkstream(workstream)
    yield* events.keepWorkstreamLinks(workstream, now)
    return yield* appendChange({ type: "workstream", workstream }, now)
  })

  const write = Effect.fnUntraced(function* (
    record: TransferRecord,
    {
      workstreamId,
      member,
      source,
      machine,
      now,
      transcriptRevision
    }: {
      readonly workstreamId: WorkstreamId
      readonly member: MemberId
      readonly source: MemberId | undefined
      readonly machine: OwningMachine
      readonly now: number
      readonly transcriptRevision: number
    }
  ) {
    const mapAuthor = (author: Author): Author =>
      author.memberId === undefined ? author : { ...author, memberId: member }

    switch (record.type) {
      case "entry": {
        const { entry: given } = record
        if (given.workstreamId !== workstreamId) return yield* invalid()
        if (Option.isSome(yield* findEntry(given.id))) return yield* conflict()
        // An imported person stamp cannot claim another member of this Coordinator.
        if (
          (given.author.memberId !== undefined && given.author.memberId !== source) ||
          (given.recordedBy?.memberId !== undefined && given.recordedBy.memberId !== source)
        )
          return yield* invalid()
        if (given.session !== undefined) yield* requireSession(machine, given.session.id)
        const { body } = given
        if (body.type === "evidence" || body.type === "pointer")
          yield* requireSession(machine, body.turn.id)
        if (body.type === "check") yield* requireSession(machine, body.checkedTurn.id)

        const entry = {
          ...given,
          author: mapAuthor(given.author),
          ...(given.recordedBy === undefined ? {} : { recordedBy: mapAuthor(given.recordedBy) })
        }
        const { cursor } = yield* appendChange({ type: "entry", entry }, now)
        yield* insertEntry({
          id: entry.id,
          workstreamId,
          cursor,
          kind: entry.body.type,
          entry
        })
        if (entry.body.type === "decision") {
          for (const id of entry.body.supersedes) {
            const found = yield* findEntry(id)
            if (Option.isNone(found) || found.value.workstreamId !== workstreamId)
              return yield* conflict()
          }
        }
        yield* events.keepLinks(entry)
        if (entry.body.type === "evidence") {
          const { turn, decisions, lateDecisions } = entry.body
          yield* sql`
            INSERT INTO evidence_turns (session_id, turn, entry_id)
            VALUES (${turn.id}, ${turn.turn}, ${entry.id})
          `
          for (const id of [...decisions, ...lateDecisions]) {
            const found = yield* findEntry(id)
            if (Option.isNone(found) || found.value.workstreamId !== workstreamId)
              return yield* conflict()
            yield* sql`
              INSERT INTO evidenced_decisions (decision_id, entry_id) VALUES (${id}, ${entry.id})
            `
          }
        }
        return
      }

      case "attachment": {
        const { sessionId, attachedAt } = record.attachment
        const attachment = {
          sessionId,
          attachedAt,
          workstreamId: record.attachment.workstreamId,
          ...(machine === null ? {} : { machineId: machine })
        }
        if (attachment.workstreamId !== workstreamId) return yield* invalid()
        yield* requireSession(machine, sessionId)
        const current = yield* findAttachment(sessionId)
        if (Option.isSome(current))
          return yield* new WorkstreamTransferRefused({
            reason: "session_attached",
            attachedTo: current.value.title
          })
        const { cursor } = yield* appendChange({ type: "session_attached", attachment }, now)
        yield* sql`
          INSERT INTO session_attachments (session_id, workstream_id, attached_at, cursor)
          VALUES (${sessionId}, ${workstreamId}, ${attachedAt}, ${cursor})
        `
        // Its transcript, of an earlier workstream here, may be followed.
        yield* sql.afterCommit(transcripts.wake(sessionId))
        return
      }

      case "follow":
        return

      case "transcript": {
        const { sessionId, update } = record
        const attachment = yield* findAttachment(sessionId)
        if (Option.isNone(attachment) || attachment.value.workstreamId !== workstreamId)
          return yield* invalid()
        const { cursor, timestamp, cut } = update
        const { cursor: through } = yield* head(sessionId)
        // The session was in a workstream here before, and its transcript of
        // then stayed: the first value at a cursor is kept (0022).
        if (cursor <= through) return
        if (cursor !== through + 1) return yield* invalid()
        const json = yield* Schema.encodeEffect(Schema.fromJsonString(SessionUpdate))(update.update)
        if (Buffer.byteLength(json) > maxTranscriptUpdateBytes) return yield* invalid()
        yield* sql`
          INSERT INTO transcript_updates
            (session_id, cursor, timestamp, update_json, cut, export_revision)
          VALUES (${sessionId}, ${cursor}, ${timestamp}, ${json}, ${cut}, ${transcriptRevision})
        `
        return
      }

      case "workflow": {
        const { workflow, version: given } = record
        if (workflow.id !== given.workflowId || workflow.latestVersion !== given.version)
          return yield* invalid()
        if (
          (given.member !== undefined && given.member.id !== source) ||
          (given.author.memberId !== undefined && given.author.memberId !== source)
        )
          return yield* invalid()
        const nameKey = workflowNameKey(workflow.name)
        const named = yield* findWorkflowByName(nameKey)
        if (Option.isSome(named) && named.value.id !== workflow.id) {
          const existing = yield* findVersion({
            workflowId: named.value.id,
            version: named.value.latestVersion
          })
          if (Option.isSome(existing) && isDeepStrictEqual(existing.value.value.body, given.body))
            return
          return yield* new WorkstreamTransferRefused({
            reason: "workflow_name_taken",
            workflowName: workflow.name
          })
        }
        const existing = yield* findVersion({ workflowId: workflow.id, version: given.version })
        if (Option.isSome(existing)) {
          if (isDeepStrictEqual(existing.value.value.body, given.body)) return
          return yield* new WorkstreamTransferRefused({
            reason: "workflow_version_conflict",
            workflowName: workflow.name
          })
        }

        yield* requireSession(machine, given.session.id)
        const version: WorkflowVersion = {
          ...given,
          author: mapAuthor(given.author),
          ...(given.member === undefined ? {} : { member: { ...given.member, id: member } })
        }
        const current = yield* findWorkflow(workflow.id)
        const latest =
          Option.isSome(current) && current.value.latestVersion > given.version
            ? current.value
            : workflow
        yield* sql`
          INSERT INTO workflows (id, name, name_key, latest_version, created_at, updated_at)
          VALUES (${latest.id}, ${latest.name}, ${workflowNameKey(latest.name)},
                  ${latest.latestVersion}, ${latest.createdAt}, ${latest.updatedAt})
          ON CONFLICT (id) DO UPDATE SET name = excluded.name, name_key = excluded.name_key,
            latest_version = excluded.latest_version, updated_at = excluded.updated_at
        `
        const { cursor } = yield* appendChange(
          { type: "workflow_version", workflow: latest, version },
          now
        )
        const encoded = yield* Schema.encodeEffect(StoredWorkflowVersion)(version)
        yield* sql`
          INSERT INTO workflow_versions (workflow_id, version, version_json, cursor)
          VALUES (${workflow.id}, ${version.version}, ${encoded}, ${cursor})
        `
        return
      }
    }
  })

  return { create, findWorkstream, write }
}
