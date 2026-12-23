import {
  maxTranscriptBatch,
  maxTranscriptUpdateBytes,
  SessionId,
  type SessionUpdate,
  type SessionUpdateEnvelope,
  type TranscriptSession,
  transcriptSessionPageSize,
  type UploadTranscriptUpdate
} from "@kunkodo/protocol"
import { Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { CoordinatorConnection, CoordinatorConnectionError } from "./CoordinatorConnection.ts"
import { StoredUpdate } from "./SessionLog.ts"
import { storeFailures } from "./StoreFailure.ts"
import { UpdateLog } from "./UpdateLog.ts"

const utf8 = new TextEncoder()
const bytes = (text: string) => utf8.encode(text).byteLength

function clipText(
  source: string,
  size: (text: string) => number,
  withText: (marked: string) => SessionUpdate
) {
  const originalSize = size(source)
  let start = 0
  let end = Math.min(source.length, maxTranscriptUpdateBytes)
  let best: { readonly updateJson: string; readonly cut: number } | undefined
  return Effect.gen(function* () {
    while (start <= end) {
      const middle = Math.floor((start + end) / 2)
      // Keep a surrogate pair whole at the end of the retained prefix.
      const codePoint = source.codePointAt(middle - 1)
      const boundary = codePoint !== undefined && codePoint > 0xffff ? middle - 1 : middle
      const prefix = source.slice(0, boundary)
      const cut = originalSize - size(prefix)
      const marked = prefix + `\n[Transcript update cut: ${cut} JSON bytes omitted]`
      const updateJson = yield* Schema.encodeEffect(StoredUpdate)(withText(marked))
      if (bytes(updateJson) <= maxTranscriptUpdateBytes) {
        best = { updateJson, cut }
        start = middle + 1
      } else {
        end = middle - 1
      }
    }
    return best
  })
}

const jsonTextBytes = (text: string) => bytes(JSON.stringify(text))

const clipKnownText = (update: SessionUpdate) => {
  switch (update.sessionUpdate) {
    case "tool_call_update":
      if (typeof update.rawOutput === "string")
        return clipText(update.rawOutput, jsonTextBytes, (rawOutput) => ({ ...update, rawOutput }))
      break
    case "tool_call_content_chunk": {
      const { content } = update
      if (content.type === "content" && content.content.type === "text") {
        return clipText(content.content.text, jsonTextBytes, (text) => ({
          ...update,
          content: { ...content, content: { type: "text", text } }
        }))
      }
      if (content.type === "diff" && content.patch) {
        const patch = content.patch
        return clipText(patch.text, jsonTextBytes, (text) => ({
          ...update,
          content: { ...content, patch: { ...patch, text } }
        }))
      }
      break
    }
    case "agent_message_chunk":
    case "agent_thought_chunk":
      if (update.content.type === "text")
        return clipText(update.content.text, jsonTextBytes, (text) => ({
          ...update,
          content: { type: "text", text }
        }))
      break
  }
  return Effect.undefined
}

export const prepareTranscriptUpdate = Effect.fn("TranscriptUpload.prepare")(function* ({
  update,
  ...stamp
}: SessionUpdateEnvelope): Effect.fn.Return<UploadTranscriptUpdate, Schema.SchemaError> {
  const updateJson = yield* Schema.encodeEffect(StoredUpdate)(update)
  if (bytes(updateJson) <= maxTranscriptUpdateBytes) return { ...stamp, updateJson, cut: null }
  const shaped = yield* clipKnownText(update)
  if (shaped) return { ...stamp, ...shaped }
  // Any update shape, including one newer than this manager, can be recorded
  // as a readable preview of its original JSON at the same cursor.
  const preview = yield* clipText(updateJson, bytes, (description) => ({
    sessionUpdate: "notice",
    severity: "warning",
    title: `Transcript update cut (${update.sessionUpdate})`,
    description
  }))
  // An empty preview with the marker fits in the cap.
  if (preview === undefined) return yield* Effect.die("Transcript preview does not fit")
  return { ...stamp, ...preview }
})

const Key = Schema.Struct({ logId: Schema.String, sessionId: SessionId })
const Cursor = Schema.Struct({ cursor: Schema.Natural })

/**
 * The update log itself is the durable queue. Discovery comes from a bounded
 * scan of the Coordinator's current attachments, including attachments made
 * by the client while this process was stopped. One batch per session per
 * pass lets short logs make progress alongside old logs being backfilled.
 */
export const TranscriptUploadLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const coordinator = yield* CoordinatorConnection
    const updates = yield* UpdateLog
    const sql = yield* SqlClient.SqlClient

    const find = SqlSchema.findOneOption({
      Request: Key,
      Result: Cursor,
      execute: ({ logId, sessionId }) => sql`
        SELECT cursor FROM coordinator_transcripts WHERE log_id = ${logId} AND session_id = ${sessionId}
      `
    })
    const remember = SqlSchema.void({
      Request: Schema.Struct({ ...Key.fields, ...Cursor.fields }),
      execute: ({ logId, sessionId, cursor }) => sql`
        INSERT INTO coordinator_transcripts (log_id, session_id, cursor)
        VALUES (${logId}, ${sessionId}, ${cursor})
        ON CONFLICT (log_id, session_id) DO UPDATE SET cursor = excluded.cursor
      `
    })
    const anyLocalUpdates = SqlSchema.findOneOption({
      Request: Schema.Void,
      Result: Cursor,
      execute: () => sql`SELECT cursor FROM session_updates LIMIT 1`
    })(undefined)

    const send = Effect.fn("TranscriptUpload.send")(
      function* (logId: string, { sessionId, headCursor }: TranscriptSession) {
        const key = { logId, sessionId }
        const saved = yield* find(key)
        // A restore can roll back the transcript even if no change-log entry
        // was lost. A lower remote head requires replay from there.
        const afterCursor = Math.min(headCursor, Option.getOrUndefined(saved)?.cursor ?? 0)
        const page = yield* updates.read(sessionId, { afterCursor, limit: maxTranscriptBatch })
        const [first, ...rest] = page
        if (first === undefined) return false
        const prepared = [
          yield* prepareTranscriptUpdate(first),
          ...(yield* Effect.forEach(rest, prepareTranscriptUpdate))
        ] as const
        const { cursor } = yield* coordinator.manager(
          Effect.fnUntraced(function* (client) {
            const health = yield* client.Health()
            if (health.changeLogId !== logId)
              return yield* new CoordinatorConnectionError({ step: "unconfirmed" })
            return yield* client.UploadTranscript({ sessionId, updates: prepared })
          })
        )
        if (cursor !== prepared.at(-1)!.cursor)
          return yield* new CoordinatorConnectionError({ step: "unconfirmed" })
        yield* remember({ ...key, cursor })
        return true
      },
      Effect.catchTags(storeFailures("TranscriptUpload.send"))
    )

    const pass = Effect.fn("TranscriptUpload.pass")(function* () {
      if (Option.isNone(yield* anyLocalUpdates)) return false
      let afterSessionId: SessionId | undefined
      let uploaded = false
      do {
        const { sessions, changeLogId } = yield* coordinator.manager((client) =>
          client.ListTranscriptSessions(afterSessionId === undefined ? {} : { afterSessionId })
        )
        for (const session of sessions) {
          const sent = yield* send(changeLogId, session).pipe(
            Effect.catchTags({
              // A detach during discovery or a session whose owner changed
              // before the upload must never prevent another log from moving.
              SessionNotAttached: () => Effect.succeed(false),
              SessionNotOnMachine: () => Effect.succeed(false),
              InvalidTranscriptBatch: ({ reason }) =>
                Effect.logWarning("Transcript batch was refused", session.sessionId, reason).pipe(
                  Effect.as(false)
                ),
              StoreError: () => Effect.succeed(false),
              CoordinatorConnectionError: (error) =>
                error.step === "unconfirmed"
                  ? Effect.logDebug("Transcript upload was unconfirmed", session.sessionId).pipe(
                      Effect.as(false)
                    )
                  : Effect.fail(error)
            })
          )
          uploaded ||= sent
        }
        afterSessionId =
          sessions.length === transcriptSessionPageSize ? sessions.at(-1)?.sessionId : undefined
      } while (afterSessionId !== undefined)
      return uploaded
    })

    yield* Effect.gen(function* () {
      while (true) {
        const uploaded = yield* pass().pipe(
          Effect.catch((error) =>
            Effect.logDebug("Transcript upload will retry", error._tag).pipe(Effect.as(false))
          ),
          // A Coordinator from before this RPC answers with a defect.
          Effect.catchDefect(() => Effect.succeed(false))
        )
        if (!uploaded) yield* Effect.sleep("2 seconds")
      }
    }).pipe(Effect.forkScoped)
  })
)
