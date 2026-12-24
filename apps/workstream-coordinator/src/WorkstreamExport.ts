import {
  Attachment,
  Entry,
  type ExportWorkstreamInput,
  MemberId,
  SessionId,
  SessionUpdate,
  Subscription,
  type TransferHeader,
  type StoreError,
  type TransferPosition,
  type TransferRecord,
  TranscriptUpdate,
  WorkflowForTransfer,
  WorkstreamId,
  WorkstreamNotFound,
  WorkstreamTransferRefused
} from "@kunkodo/protocol"
import { Effect, Option, Schema } from "effect"
import { type SqlClient, SqlSchema } from "effect/sql"
import type { ChangeLog } from "./ChangeLog.ts"
import { WorkstreamRow, workstreamColumns } from "./WorkstreamStore.ts"
import { storeFailures } from "./StoreFailure.ts"

type Position = typeof TransferPosition.Type
type Item = { readonly key: string; readonly cursor: number; readonly record: TransferRecord }
const first = (section: Position["section"]): Position => ({ section, key: "", cursor: 0 })
const following = {
  entry: "attachment",
  attachment: "follow",
  follow: "transcript",
  transcript: "workflow"
} as const
const pageSize = 16

export const makeWorkstreamExport = (sql: SqlClient.SqlClient, log: typeof ChangeLog.Service) => {
  const workstream = SqlSchema.findOneOption({
    Request: WorkstreamId,
    Result: WorkstreamRow,
    execute: (id) => sql`SELECT ${workstreamColumns(sql)} FROM workstreams WHERE id = ${id}`
  })
  const sourceMember = SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ id: MemberId }),
    execute: () => sql`
      SELECT member_id AS id FROM local_member
      WHERE NOT EXISTS (SELECT 1 FROM machines)
    `
  })
  const transcriptRevision = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ revision: Schema.Natural }),
    execute: () => sql`SELECT revision FROM transcript_export_revision`
  })(undefined).pipe(Effect.catchTag("NoSuchElementError", Effect.die))

  const pinRevision = SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ revision: Schema.Natural }),
    execute: () => sql`SELECT revision FROM workflow_export_revision`
  })(undefined).pipe(Effect.catchTag("NoSuchElementError", Effect.die))

  const entries = SqlSchema.findAll({
    Request: Schema.Struct({ id: WorkstreamId, cursor: Schema.Natural }),
    Result: Schema.Struct({ cursor: Schema.Natural, entry: Schema.fromJsonString(Entry) }),
    execute: ({ id, cursor }) => sql`
      SELECT cursor, entry_json AS entry FROM entries
      WHERE workstream_id = ${id} AND cursor > ${cursor}
      ORDER BY cursor LIMIT 1
    `
  })
  const attachments = SqlSchema.findAll({
    Request: Schema.Struct({ id: WorkstreamId, key: Schema.String }),
    Result: Schema.Struct({
      ...Attachment.fields,
      events: Schema.Natural
    }),
    execute: ({ id, key }) => sql`
      SELECT a.session_id AS "sessionId", a.workstream_id AS "workstreamId",
             a.attached_at AS "attachedAt",
             (SELECT COUNT(*) FROM events e
              WHERE e.subscriber_key = 'session:' || a.session_id) AS events
      FROM session_attachments a
      WHERE a.workstream_id = ${id} AND a.session_id > ${key}
      ORDER BY a.session_id LIMIT ${pageSize}
    `
  })
  const follows = SqlSchema.findAll({
    Request: Schema.Struct({ id: WorkstreamId, cursor: Schema.Natural }),
    Result: Schema.Struct({
      sessionId: SessionId,
      cursor: Schema.Natural,
      value: Schema.fromJsonString(Subscription)
    }),
    execute: ({ id, cursor }) => sql`
      SELECT a.session_id AS "sessionId", s.cursor, s.subscription_json AS value
      FROM session_attachments a JOIN subscriptions s ON s.subscriber_key = 'session:' || a.session_id
      WHERE a.workstream_id = ${id} AND s.ended_at IS NULL AND s.cursor > ${cursor}
      ORDER BY s.cursor LIMIT ${pageSize}
    `
  })
  const transcripts = SqlSchema.findAll({
    Request: Schema.Struct({
      id: WorkstreamId,
      through: Schema.Natural,
      key: Schema.String,
      cursor: Schema.Natural
    }),
    Result: Schema.Struct({
      sessionId: SessionId,
      ...TranscriptUpdate.fields,
      update: Schema.fromJsonString(SessionUpdate)
    }),
    execute: ({ id, through, key, cursor }) => sql`
      SELECT t.session_id AS "sessionId", t.cursor, t.timestamp, t.update_json AS "update", t.cut
      FROM session_attachments a JOIN transcript_updates t USING (session_id)
      WHERE a.workstream_id = ${id} AND t.export_revision <= ${through}
        AND (t.session_id > ${key} OR (t.session_id = ${key} AND t.cursor > ${cursor}))
      ORDER BY t.session_id, t.cursor LIMIT ${pageSize}
    `
  })

  const versionRef = sql.onDialectOrElse({
    pg: () => ({
      workflowId: sql`CAST(subscription_json AS jsonb) #>> '{subscriber,workflowId}'`,
      version: sql`CAST(CAST(subscription_json AS jsonb) #>> '{subscriber,version}' AS INTEGER)`
    }),
    orElse: () => ({
      workflowId: sql`json_extract(subscription_json, '$.subscriber.workflowId')`,
      version: sql`json_extract(subscription_json, '$.subscriber.version')`
    })
  })
  const workflows = SqlSchema.findAll({
    Request: Schema.Struct({ id: WorkstreamId, key: Schema.String, cursor: Schema.Natural }),
    Result: Schema.Struct({
      value: Schema.fromJsonString(WorkflowForTransfer),
      enablements: Schema.Natural
    }),
    execute: ({ id, key, cursor }) => sql`
      SELECT c.change_json AS value, pins.enablements
      FROM (
        SELECT workflow_id, version, COUNT(*) AS enablements
        FROM (
          SELECT subscriber_key AS pin, ${versionRef.workflowId} AS workflow_id,
                 ${versionRef.version} AS version
          FROM subscriptions s
          WHERE target_key = ('workstream:' || ${id}) AND ended_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM workflow_export_pins p
              WHERE ('workflow:' || p.enablement_id) = s.subscriber_key)
          UNION
          SELECT 'workflow:' || enablement_id AS pin, workflow_id, version
          FROM workflow_export_pins WHERE workstream_id = ${id} AND active = 1
        ) AS refs
        GROUP BY workflow_id, version
      ) AS pins
      JOIN workflow_versions v ON v.workflow_id = pins.workflow_id AND v.version = pins.version
      JOIN changes c ON c.cursor = v.cursor
      WHERE v.workflow_id > ${key} OR (v.workflow_id = ${key} AND v.version > ${cursor})
      ORDER BY v.workflow_id, v.version LIMIT 1
    `
  })

  const readFrom = Effect.fnUntraced(function* (
    header: typeof TransferHeader.Type,
    after: Position
  ) {
    const { key, cursor: afterCursor, section } = after
    const id = header.workstream.id
    switch (section) {
      case "entry":
        return (yield* entries({ id, cursor: afterCursor })).map(({ cursor, entry }): Item => ({
          key: "",
          cursor,
          record: { type: "entry", entry }
        }))
      case "attachment":
        return (yield* attachments({ id, key })).map(({ events, ...attachment }): Item => ({
          key: attachment.sessionId,
          cursor: 0,
          record: { type: "attachment", attachment, events }
        }))
      case "follow":
        return (yield* follows({ id, cursor: afterCursor })).map(
          ({ sessionId, cursor, value }): Item => ({
            key: "",
            cursor,
            record: { type: "follow", sessionId, target: value.target }
          })
        )
      case "transcript":
        return (yield* transcripts({
          id,
          key,
          cursor: afterCursor,
          through: header.transcriptRevision
        })).map(({ sessionId, ...update }): Item => ({
          key: sessionId,
          cursor: update.cursor,
          record: { type: "transcript", sessionId, update }
        }))
      case "workflow":
        return (yield* workflows({ id, key, cursor: afterCursor })).map(
          ({ value, enablements }): Item => ({
            key: value.workflow.id,
            cursor: value.version.version,
            record: { type: "workflow", ...value, enablements }
          })
        )
    }
  })

  return Effect.fn("WorkstreamTransfer.export")(
    function* (
      input: typeof ExportWorkstreamInput.Type,
      authorize: Effect.Effect<void, StoreError>
    ) {
      yield* sql.onDialectOrElse({
        pg: () => sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`,
        orElse: () => Effect.void
      })
      yield* authorize
      const headCursor = yield* log.readHead
      const { revision } = yield* transcriptRevision
      const pins = (yield* pinRevision).revision
      const { snapshot, after, workstreamId } = input
      if (
        (after === undefined) !== (snapshot === undefined) ||
        (snapshot !== undefined &&
          (snapshot.changeLogId !== log.id ||
            snapshot.headCursor !== headCursor ||
            snapshot.pinRevision !== pins ||
            snapshot.transcriptRevision > revision))
      ) {
        return yield* new WorkstreamTransferRefused({ reason: "source_changed" })
      }
      const found = yield* workstream(workstreamId)
      if (Option.isNone(found)) return yield* new WorkstreamNotFound({ workstreamId })
      const member = yield* sourceMember(undefined)
      const header: typeof TransferHeader.Type = {
        workstream: found.value,
        changeLogId: log.id,
        headCursor,
        transcriptRevision: snapshot?.transcriptRevision ?? revision,
        pinRevision: pins,
        ...(Option.isSome(member) ? { sourceMemberId: member.value.id } : {})
      }
      let position = after ?? first("entry")
      for (;;) {
        const items = yield* readFrom(header, position)
        const last = items[items.length - 1]
        if (last !== undefined) {
          return {
            header,
            records: items.map(({ record }) => record),
            next: { section: position.section, key: last.key, cursor: last.cursor }
          }
        }
        if (position.section === "workflow") return { header, records: [] }
        position = first(following[position.section])
      }
    },
    sql.withTransaction,
    Effect.catchTags(storeFailures("WorkstreamTransfer.export"))
  )
}
