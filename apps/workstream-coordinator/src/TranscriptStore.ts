import {
  InvalidTranscriptBatch,
  maxTranscriptBatch,
  SessionId,
  SessionNotAttached,
  SessionNotFound,
  SessionNotOnMachine,
  SessionUpdate,
  type StoreError,
  type TranscriptPage,
  type TranscriptAttachment,
  TranscriptRange,
  TranscriptSession,
  transcriptSessionPageSize,
  TranscriptUpdate,
  UploadTranscriptInput
} from "@kunkodo/protocol"
import { Context, Effect, Latch, Layer, Option, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { ownTransaction } from "./ChangeLog.ts"
import { makeSessionMachines, OwningMachine } from "./SessionMachines.ts"
import { takeTranscriptExportRevision } from "./TranscriptExportRevision.ts"
import { storeFailures } from "./StoreFailure.ts"

const StoredUpdate = Schema.fromJsonString(SessionUpdate)
const TranscriptRow = Schema.Struct({ ...TranscriptUpdate.fields, update: StoredUpdate })

export class TranscriptStore extends Context.Service<
  TranscriptStore,
  {
    list(
      machine: OwningMachine,
      afterSessionId?: SessionId
    ): Effect.Effect<readonly TranscriptSession[], StoreError>
    attachment(
      machine: OwningMachine,
      sessionId: SessionId
    ): Effect.Effect<Option.Option<TranscriptAttachment>, StoreError>
    upload(
      machine: OwningMachine,
      authorize: Effect.Effect<void, StoreError>,
      input: UploadTranscriptInput
    ): Effect.Effect<
      { readonly cursor: number },
      InvalidTranscriptBatch | SessionNotOnMachine | SessionNotAttached | StoreError
    >
    read(range: TranscriptRange): Effect.Effect<TranscriptPage, SessionNotFound | StoreError>
    follow(
      sessionId: SessionId,
      afterCursor?: number
    ): Stream.Stream<TranscriptUpdate, SessionNotFound | StoreError>
    /** Tells those who follow the session that an import committed more of it. */
    wake(sessionId: SessionId): Effect.Effect<void>
  }
>()("kunkodo/workstream-coordinator/TranscriptStore") {
  static readonly layer = Layer.effect(
    TranscriptStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const owners = makeSessionMachines(sql)
      // Like ChangeFeed, only this database's one process runs writes and
      // holds its subscribers (SingleProcess). They fetch committed rows.
      const subscribers = new Map<SessionId, Set<Latch.Latch>>()

      const wake = (sessionId: SessionId) =>
        Effect.suspend(() =>
          Effect.forEach(subscribers.get(sessionId) ?? [], (news) => news.open, { discard: true })
        )

      const head = SqlSchema.findOne({
        Request: SessionId,
        Result: Schema.Struct({ cursor: Schema.Natural }),
        execute: (id) => sql`
          SELECT COALESCE(MAX(cursor), 0) AS cursor FROM transcript_updates WHERE session_id = ${id}
        `
      })
      const attached = SqlSchema.findOneOption({
        Request: SessionId,
        Result: Schema.Struct({ session_id: SessionId }),
        execute: (id) => sql`SELECT session_id FROM session_attachments WHERE session_id = ${id}`
      })
      const listAttached = SqlSchema.findAll({
        Request: Schema.Struct({
          machine: OwningMachine,
          afterSessionId: Schema.optionalKey(SessionId)
        }),
        Result: TranscriptSession,
        execute: ({ machine, afterSessionId }) => sql`
          SELECT a.session_id AS "sessionId", COALESCE((
            SELECT MAX(t.cursor) FROM transcript_updates t WHERE t.session_id = a.session_id
          ), 0) AS "headCursor"
          FROM session_machines m JOIN session_attachments a USING (session_id)
          WHERE ${machine === null ? sql`m.machine_id IS NULL` : sql`m.machine_id = ${machine}`}
          ${afterSessionId === undefined ? sql`` : sql`AND m.session_id > ${afterSessionId}`}
          ORDER BY m.session_id
          LIMIT ${transcriptSessionPageSize}
        `
      })

      const insert = SqlSchema.void({
        Request: Schema.Struct({
          session_id: SessionId,
          cursor: TranscriptUpdate.fields.cursor,
          timestamp: TranscriptUpdate.fields.timestamp,
          update_json: Schema.String,
          cut: TranscriptUpdate.fields.cut,
          export_revision: Schema.Natural
        }),
        execute: (row) => sql`
          INSERT INTO transcript_updates ${sql.insert(row)}
          ON CONFLICT (session_id, cursor) DO NOTHING
        `
      })
      const commit = Effect.fn("TranscriptStore.commit")(
        function* (
          machine: OwningMachine,
          authorize: Effect.Effect<void, StoreError>,
          { sessionId, updates }: UploadTranscriptInput
        ) {
          yield* authorize
          // Unlike an attach or start, this write cannot claim a session.
          if (!(yield* owners.has(machine, sessionId)))
            return yield* new SessionNotOnMachine({ sessionId })
          if (Option.isNone(yield* attached(sessionId)))
            return yield* new SessionNotAttached({ sessionId })
          const { cursor: through } = yield* head(sessionId)
          const revision =
            updates[updates.length - 1]!.cursor > through
              ? (yield* takeTranscriptExportRevision(sql)).revision
              : 0
          let previous = updates[0].cursor - 1
          if (previous > through) return yield* new InvalidTranscriptBatch({ reason: "cursor_gap" })
          for (const { cursor, timestamp, updateJson, cut } of updates) {
            if (cursor !== previous + 1)
              return yield* new InvalidTranscriptBatch({ reason: "cursor_gap" })
            previous = cursor
            if (cursor <= through) continue
            yield* Schema.decodeEffect(StoredUpdate)(updateJson).pipe(
              Effect.mapError(() => new InvalidTranscriptBatch({ reason: "invalid_update" }))
            )
            yield* insert({
              session_id: sessionId,
              cursor,
              timestamp,
              update_json: updateJson,
              cut,
              export_revision: revision
            })
          }
          if (previous > through) yield* sql.afterCommit(wake(sessionId))
          return { cursor: previous }
        },
        ownTransaction(sql),
        Effect.catchTags({
          ...storeFailures("TranscriptStore.upload"),
          NoSuchElementError: Effect.die
        })
      )

      const range = SqlSchema.findAll({
        Request: Schema.Struct({ ...TranscriptRange.fields, through: Schema.Natural }),
        Result: TranscriptRow,
        execute: ({ sessionId, afterCursor, limit, through }) => sql`
          SELECT cursor, timestamp, update_json AS "update", cut FROM transcript_updates
          WHERE session_id = ${sessionId} AND cursor > ${afterCursor ?? 0} AND cursor <= ${through}
          ORDER BY cursor
          LIMIT ${limit}
        `
      })
      const read = Effect.fn("TranscriptStore.read")(
        function* (input: TranscriptRange) {
          const { cursor: headCursor } = yield* head(input.sessionId)
          if (headCursor === 0 && Option.isNone(yield* attached(input.sessionId)))
            return yield* new SessionNotFound({ sessionId: input.sessionId })
          const updates =
            input.limit === 0
              ? []
              : yield* range({
                  ...input,
                  through: headCursor,
                  limit: Math.min(input.limit, maxTranscriptBatch)
                })
          return { updates, headCursor }
        },
        sql.withTransaction,
        Effect.catchTags({
          ...storeFailures("TranscriptStore.read"),
          NoSuchElementError: Effect.die
        })
      )

      return TranscriptStore.of({
        list: (machine, afterSessionId) =>
          listAttached({
            machine,
            ...(afterSessionId === undefined ? {} : { afterSessionId })
          }).pipe(Effect.catchTags(storeFailures("TranscriptStore.list"))),
        attachment: Effect.fn("TranscriptStore.attachment")(
          function* (machine, sessionId) {
            if (!(yield* owners.has(machine, sessionId))) return Option.none()
            const headCursor = Option.isSome(yield* attached(sessionId))
              ? (yield* head(sessionId)).cursor
              : null
            return Option.some({ sessionId, headCursor })
          },
          sql.withTransaction,
          Effect.catchTags({
            ...storeFailures("TranscriptStore.attachment"),
            NoSuchElementError: Effect.die
          })
        ),
        upload: commit,
        read,
        wake,
        follow: (sessionId, afterCursor = 0) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const news = yield* Latch.make()
              yield* Effect.acquireRelease(
                Effect.sync(() => {
                  const listeners = subscribers.get(sessionId) ?? new Set<Latch.Latch>()
                  listeners.add(news)
                  subscribers.set(sessionId, listeners)
                  return listeners
                }),
                (listeners) =>
                  Effect.sync(() => {
                    listeners.delete(news)
                    if (listeners.size === 0) subscribers.delete(sessionId)
                  })
              )
              return Stream.paginate(
                afterCursor,
                Effect.fnUntraced(function* (after: number) {
                  while (true) {
                    yield* news.close
                    const { updates } = yield* read({
                      sessionId,
                      afterCursor: after,
                      limit: maxTranscriptBatch
                    })
                    const last = updates.at(-1)
                    if (last !== undefined) return [updates, Option.some(last.cursor)] as const
                    yield* news.await
                  }
                })
              )
            })
          )
      })
    })
  )
}
