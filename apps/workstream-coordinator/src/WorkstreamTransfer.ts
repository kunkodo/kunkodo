import {
  type FinishWorkstreamImportInput,
  type ImportWorkstreamPageInput,
  type Member,
  type StoreError,
  TransferHeader,
  TransferPage,
  WorkstreamImportReceipt,
  WorkstreamTransferId,
  WorkstreamTransferRefused
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ChangeFeed } from "./ChangeFeed.ts"
import { ChangeLog, maxPageBytes, ownTransaction } from "./ChangeLog.ts"
import { IdGenerator } from "./IdGenerator.ts"
import type { OwningMachine } from "./SessionMachines.ts"
import { storeFailures } from "./StoreFailure.ts"
import { takeTranscriptExportRevision } from "./TranscriptExportRevision.ts"
import { TranscriptStore } from "./TranscriptStore.ts"
import { makeWorkflowExportPins } from "./WorkflowExportPins.ts"
import { makeWorkstreamExport } from "./WorkstreamExport.ts"
import { makeImportRecords } from "./WorkstreamImportRecords.ts"

const StoredHeader = Schema.fromJsonString(TransferHeader)
const StoredRecords = Schema.fromJsonString(TransferPage.fields.records)
const StoredReceipt = Schema.fromJsonString(WorkstreamImportReceipt)
const invalid = () => new WorkstreamTransferRefused({ reason: "invalid_page" })
const incomplete = () => new WorkstreamTransferRefused({ reason: "incomplete_transfer" })

interface ImportOwner {
  readonly machine: OwningMachine
  readonly authorize: Effect.Effect<Member, StoreError>
}

const ownerOf = ({ machine }: ImportOwner) => machine ?? "local"

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const log = yield* ChangeLog
  const ids = yield* IdGenerator
  const feed = yield* ChangeFeed
  const rows = makeImportRecords(sql, ids, yield* TranscriptStore)
  const read = makeWorkstreamExport(sql, log)
  const transaction = ownTransaction(sql)

  const find = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({
      id: WorkstreamTransferId,
      header: Schema.String,
      receipt: Schema.NullOr(StoredReceipt)
    }),
    execute: (owner) => sql`
      SELECT id, header_json AS header, receipt_json AS receipt
      FROM workstream_imports WHERE owner = ${owner}
    `
  })
  const findTransferId = SqlSchema.findOneOption({
    Request: WorkstreamTransferId,
    Result: Schema.Struct({ id: WorkstreamTransferId }),
    execute: (id) => sql`SELECT id FROM workstream_imports WHERE id = ${id}`
  })
  const findPage = SqlSchema.findOneOption({
    Request: Schema.Struct({ id: WorkstreamTransferId, index: Schema.Natural }),
    Result: Schema.Struct({ records: Schema.String, complete: Schema.Literals([0, 1]) }),
    execute: ({ id, index }) => sql`
      SELECT records_json AS records, complete FROM workstream_import_pages
      WHERE import_id = ${id} AND page_index = ${index}
    `
  })
  const countPages = SqlSchema.findOne({
    Request: WorkstreamTransferId,
    Result: Schema.Struct({ count: Schema.Natural }),
    execute: (id) => sql`
      SELECT COUNT(*) AS count FROM workstream_import_pages WHERE import_id = ${id}
    `
  })

  const stage = Effect.fn("WorkstreamTransfer.stage")(
    function* (owner: ImportOwner, input: typeof ImportWorkstreamPageInput.Type) {
      yield* owner.authorize
      const { transferId, header, index, records } = input
      const complete = input.complete ? 1 : 0
      const headerJson = yield* Schema.encodeEffect(StoredHeader)(header)
      const recordsJson = yield* Schema.encodeEffect(StoredRecords)(records)
      if (
        header.changeLogId === log.id ||
        Buffer.byteLength(headerJson) + Buffer.byteLength(recordsJson) > maxPageBytes
      )
        return yield* invalid()

      const now = yield* Clock.currentTimeMillis
      const key = ownerOf(owner)
      const current = yield* find(key)
      if (Option.isNone(current) || current.value.id !== transferId) {
        if (index !== 0) return yield* incomplete()
        if (Option.isSome(yield* findTransferId(transferId))) return yield* invalid()
        if (Option.isSome(yield* rows.findWorkstream(header.workstream.id)))
          return yield* new WorkstreamTransferRefused({ reason: "workstream_exists" })
        if (Option.isSome(current)) yield* sql`DELETE FROM workstream_imports WHERE owner = ${key}`
        yield* sql`
          INSERT INTO workstream_imports (id, owner, header_json, updated_at)
          VALUES (${transferId}, ${key}, ${headerJson}, ${now})
        `
      } else {
        if (current.value.header !== headerJson) return yield* invalid()
        if (current.value.receipt !== null) return
      }

      const prior = yield* findPage({ id: transferId, index })
      if (Option.isSome(prior)) {
        if (prior.value.records !== recordsJson || prior.value.complete !== complete)
          return yield* invalid()
        return
      }
      const { count } = yield* countPages(transferId).pipe(
        Effect.catchTag("NoSuchElementError", Effect.die)
      )
      if (count !== index) return yield* incomplete()
      if (index > 0) {
        const previous = yield* findPage({ id: transferId, index: index - 1 })
        if (Option.isNone(previous) || previous.value.complete === 1) return yield* invalid()
      }
      yield* sql`
        INSERT INTO workstream_import_pages (import_id, page_index, complete, records_json)
        VALUES (${transferId}, ${index}, ${complete}, ${recordsJson})
      `
      yield* sql`UPDATE workstream_imports SET updated_at = ${now} WHERE id = ${transferId}`
    },
    transaction,
    Effect.catchTags(storeFailures("WorkstreamTransfer.stage"))
  )

  const finish = Effect.fn("WorkstreamTransfer.finish")(
    function* (owner: ImportOwner, input: typeof FinishWorkstreamImportInput.Type) {
      const member = yield* owner.authorize
      const { transferId, pages } = input
      const current = yield* find(ownerOf(owner))
      if (Option.isNone(current) || current.value.id !== transferId) return yield* incomplete()
      if (current.value.receipt !== null) return current.value.receipt
      const { count } = yield* countPages(transferId).pipe(
        Effect.catchTag("NoSuchElementError", Effect.die)
      )
      if (count !== pages) return yield* incomplete()
      const { workstream, sourceMemberId } = yield* Schema.decodeEffect(StoredHeader)(
        current.value.header
      )
      const now = yield* Clock.currentTimeMillis
      const { revision } = yield* takeTranscriptExportRevision(sql)
      yield* rows.create(workstream, now)
      for (let index = 0; index < pages; index++) {
        const page = yield* findPage({ id: transferId, index })
        if (Option.isNone(page) || (page.value.complete === 1) !== (index === pages - 1))
          return yield* incomplete()
        const records = yield* Schema.decodeEffect(StoredRecords)(page.value.records)
        for (const record of records) {
          yield* rows.write(record, {
            workstreamId: workstream.id,
            member: member.id,
            machine: owner.machine,
            source: sourceMemberId,
            now,
            transcriptRevision: revision
          })
        }
      }
      const receipt = { workstreamId: workstream.id, cursor: yield* log.readHead }
      const json = yield* Schema.encodeEffect(StoredReceipt)(receipt)
      yield* sql`UPDATE workstream_imports SET receipt_json = ${json} WHERE id = ${transferId}`
      yield* sql`DELETE FROM workstream_import_pages WHERE import_id = ${transferId}`
      yield* sql.afterCommit(feed.wake)
      return receipt
    },
    transaction,
    Effect.catchTags(storeFailures("WorkstreamTransfer.finish"))
  )

  const cancel = Effect.fn("WorkstreamTransfer.cancel")(
    function* (owner: ImportOwner, id: typeof WorkstreamTransferId.Type) {
      yield* owner.authorize
      yield* sql`
        DELETE FROM workstream_imports
        WHERE owner = ${ownerOf(owner)} AND id = ${id} AND receipt_json IS NULL
      `
    },
    transaction,
    Effect.catchTag("SqlError", storeFailures("WorkstreamTransfer.cancel").SqlError)
  )
  return { read, stage, finish, cancel, reportPin: makeWorkflowExportPins(sql) }
})

export class WorkstreamTransfer extends Context.Service<
  WorkstreamTransfer,
  Effect.Success<typeof make>
>()("kunkodo/workstream-coordinator/WorkstreamTransfer") {
  static readonly layer = Layer.effect(WorkstreamTransfer, make)
}
