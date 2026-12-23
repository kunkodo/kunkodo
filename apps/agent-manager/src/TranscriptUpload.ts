import {
  maxTranscriptBatch,
  maxTranscriptBatchBytes,
  transcriptBatchBytes,
  maxTranscriptUpdateBytes,
  SessionId,
  type SessionUpdate,
  type SessionUpdateEnvelope,
  type TranscriptAttachment,
  type ToolCallUpdate,
  transcriptSessionPageSize,
  type UploadTranscriptUpdate
} from "@kunkodo/protocol"
import { Clock, type Duration, Effect, Latch, Layer, Option, Schema, Stream } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import {
  CoordinatorConnection,
  CoordinatorConnectionError,
  coordinatorLogOf,
  type ManagerClient
} from "./CoordinatorConnection.ts"
import { retryDelay, serveFairly } from "./FairRetries.ts"
import { StoredUpdate } from "./SessionLog.ts"
import { storeFailures } from "./StoreFailure.ts"
import { TranscriptSignals } from "./TranscriptSignals.ts"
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

const JsonText = Schema.fromJsonString(Schema.Json)
const marker = (cut: number) => `\n[Transcript update cut: ${cut} JSON bytes omitted]`
const markerRoom = 96
const identityFields = new Set([
  "id",
  "name",
  "sessionUpdate",
  "type",
  "kind",
  "status",
  "state",
  "outcome",
  "stopReason",
  "operation",
  "format",
  "severity"
])
const displayFields = new Set([
  "text",
  "content",
  "title",
  "description",
  "message",
  "other",
  "preview"
])

type KnownUpdate = Exclude<SessionUpdate, { readonly sessionUpdate: "unknown" }>

// An update whose structure alone exceeds the cap keeps its typed envelope.
function withoutBulkyFields(update: KnownUpdate): KnownUpdate {
  const content = { type: "text", text: "" } as const
  switch (update.sessionUpdate) {
    case "tool_call_update":
      return { sessionUpdate: update.sessionUpdate, ...withoutToolData(update) }
    case "tool_call_content_chunk":
      return { ...update, content: { type: "content", content } }
    case "agent_message_chunk":
    case "agent_thought_chunk":
      return { ...update, content }
    case "user_message":
      return {
        sessionUpdate: update.sessionUpdate,
        messageId: update.messageId,
        content: [content]
      }
    case "permission_request": {
      const { subject, options, ...request } = update.request
      return {
        ...update,
        request: {
          ...request,
          subject:
            subject.type === "tool_call"
              ? { type: "tool_call", toolCall: withoutToolData(subject.toolCall) }
              : { ...subject, raw: { type: subject.raw.type } },
          options: [options[0]]
        }
      }
    }
    case "plan_update":
      if (update.plan.type === "unknown")
        return { ...update, plan: { ...update.plan, raw: { type: update.plan.raw.type } } }
      break
    case "session_info_update":
      if (update.checkout?.type === "unknown") {
        const { path, raw } = update.checkout
        return { ...update, checkout: { type: "unknown", path, raw: { type: raw.type, path } } }
      }
      break
  }
  return update
}

function withoutToolData({
  rawInput: _input,
  rawOutput: _output,
  content: _content,
  locations: _locations,
  ...tool
}: ToolCallUpdate): ToolCallUpdate {
  return tool
}

function shortenJson(
  root: Schema.Json,
  limit: number,
  compact: boolean,
  suffix = "",
  identityLimit = Infinity
) {
  let marked = false
  const visit = (value: Schema.Json, key: string, data: boolean): Schema.Json => {
    if (typeof value === "string") {
      const identity = !data && (identityFields.has(key) || key.endsWith("Id"))
      const maximum = identity ? identityLimit : limit
      if (value.length <= maximum) return value
      const split = value.codePointAt(maximum - 1)
      const boundary = split !== undefined && split > 0xffff ? Math.max(2, maximum - 1) : maximum
      const prefix = value.slice(0, boundary)
      if (!data && key === "other" && prefix.trim().length === 0) return suffix || "…"
      if (marked || (!data && !displayFields.has(key))) return prefix
      marked = true
      return prefix + suffix
    }
    if (Array.isArray(value))
      return (compact ? value.slice(0, 1) : value).map((item) => visit(item, key, data))
    if (value === null || typeof value !== "object") return value
    return Object.fromEntries(
      Object.entries(value).flatMap(([field, child]) => {
        const arbitrary = data || field === "rawInput" || field === "rawOutput" || field === "_meta"
        // A container with thousands of keys can exceed the cap even with
        // empty values. Omit optional structured tool data in that case.
        if (compact && arbitrary && child !== null && typeof child === "object") return []
        return [[field, visit(child, field, arbitrary)]]
      })
    )
  }
  return JSON.stringify(visit(root, "", false))
}

export const prepareTranscriptUpdate = Effect.fn("TranscriptUpload.prepare")(function* ({
  update,
  ...stamp
}: SessionUpdateEnvelope): Effect.fn.Return<UploadTranscriptUpdate, Schema.SchemaError> {
  const updateJson = yield* Schema.encodeEffect(StoredUpdate)(update)
  const size = bytes(updateJson)
  if (size <= maxTranscriptUpdateBytes) return { ...stamp, updateJson, cut: null }
  if (update.sessionUpdate === "unknown") {
    const preview = yield* clipText(updateJson, bytes, (description) => ({
      sessionUpdate: "notice",
      severity: "warning",
      title: "Transcript update cut",
      description
    }))
    if (preview === undefined) return yield* Effect.die("Transcript preview does not fit")
    return { ...stamp, ...preview }
  }

  const budget = maxTranscriptUpdateBytes - markerRoom
  const encodeCut = (value: Schema.Json, identityLimit = Infinity) => {
    const compact = bytes(shortenJson(value, 1, false, "", identityLimit)) > budget
    if (compact && bytes(shortenJson(value, 1, true, "", identityLimit)) > budget) return undefined
    let low = 1
    let high = maxTranscriptUpdateBytes
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (bytes(shortenJson(value, middle, compact, "", identityLimit)) <= budget) low = middle
      else high = middle - 1
    }
    const cut = size - bytes(shortenJson(value, low, compact, "", identityLimit))
    return {
      ...stamp,
      updateJson: shortenJson(value, low, compact, marker(cut), identityLimit),
      cut
    }
  }

  const value = yield* Schema.decodeEffect(JsonText)(updateJson)
  const candidate = encodeCut(value)
  if (candidate) {
    const valid = yield* Schema.decodeEffect(StoredUpdate)(candidate.updateJson).pipe(Effect.option)
    if (Option.isSome(valid)) return candidate
  }

  const reduced = yield* Schema.encodeEffect(StoredUpdate)(withoutBulkyFields(update)).pipe(
    Effect.flatMap(Schema.decodeEffect(JsonText))
  )
  // An unbounded identifier can itself exceed an entire update. Only in this
  // last fallback, keep a bounded prefix of an unusually long identity field.
  const fallback = encodeCut(reduced, 1024)
  if (!fallback) return yield* Effect.die("Minimal transcript update does not fit")
  yield* Schema.decodeEffect(StoredUpdate)(fallback.updateJson)
  return fallback
})

const Key = Schema.Struct({ logId: Schema.String, sessionId: SessionId })
const Cursor = Schema.Struct({ cursor: Schema.Natural })

const unconfirmed = () => Effect.fail(new CoordinatorConnectionError({ step: "unconfirmed" }))

// An older Coordinator may fail its side of a new RPC with a defect. Keep
// this boundary around the RPC alone, so a local defect retains its cause.
const rpcFailure = () =>
  Effect.logWarning("The Coordinator transcript RPC ended unexpectedly").pipe(
    Effect.andThen(unconfirmed)
  )

const rpcCall = <A, E>(call: Effect.Effect<A, E>, timeout: Duration.Input = "10 seconds") =>
  call.pipe(
    Effect.catchDefect(rpcFailure),
    Effect.timeoutOrElse({ duration: timeout, orElse: unconfirmed })
  )

/**
 * The local update log is the durable queue. Reconcile authoritative heads
 * once on a new connection (also after a restore), then wake on either side's
 * commits. The upload queue holds only sessions with outstanding rows.
 */
export const TranscriptUploadLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const coordinator = yield* CoordinatorConnection
    const updates = yield* UpdateLog
    const signals = yield* TranscriptSignals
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

    const connected = Effect.fn("TranscriptUpload.connected")(function* (client: ManagerClient) {
      const log = yield* coordinatorLogOf(client).pipe(Effect.catchDefect(rpcFailure))
      const changed = yield* Latch.make()
      const attached = new Map<SessionId, number>()
      const pending = new Set<SessionId>()
      const attachments = new Map<SessionId, TranscriptAttachment>()
      const enqueue = (sessionId: SessionId) =>
        Effect.gen(function* () {
          if (!attached.has(sessionId)) return
          pending.add(sessionId)
          yield* changed.open
        })
      yield* signals.listen(enqueue)

      const consider = Effect.fnUntraced(function* ({
        sessionId,
        headCursor
      }: TranscriptAttachment) {
        if (headCursor === null) {
          attached.delete(sessionId)
          pending.delete(sessionId)
          return
        }
        // The Coordinator's head is also a confirmation. On reconnect, use
        // it as the baseline even if import or restore changed it meanwhile.
        const cursor = Math.max(attached.get(sessionId) ?? 0, headCursor)
        attached.set(sessionId, cursor)
        const localHead = yield* updates.latestCursor(sessionId)
        if (localHead > cursor) pending.add(sessionId)
        if (localHead > 0) {
          const key = { logId: log.id, sessionId }
          const saved = yield* find(key)
          if (Option.getOrUndefined(saved)?.cursor !== cursor) yield* remember({ ...key, cursor })
        }
      })

      const send = Effect.fn("TranscriptUpload.send")(
        function* (sessionId: SessionId) {
          const afterCursor = attached.get(sessionId)
          if (afterCursor === undefined) {
            pending.delete(sessionId)
            return
          }
          const page = yield* updates.read(sessionId, { afterCursor, limit: maxTranscriptBatch })
          const [first, ...rest] = page
          if (first === undefined) {
            pending.delete(sessionId)
            // An append can have committed between the read and clearing due.
            if ((yield* updates.latestCursor(sessionId)) > afterCursor) yield* enqueue(sessionId)
            return
          }
          const batch: [UploadTranscriptUpdate, ...UploadTranscriptUpdate[]] = [
            yield* prepareTranscriptUpdate(first)
          ]
          for (const next of rest) {
            const prepared = yield* prepareTranscriptUpdate(next)
            if (transcriptBatchBytes([...batch, prepared]) > maxTranscriptBatchBytes) break
            batch.push(prepared)
          }
          const { cursor } = yield* rpcCall(
            client.UploadTranscript({ sessionId, updates: batch }),
            "60 seconds"
          )
          if (cursor !== batch.at(-1)!.cursor) return yield* unconfirmed()
          yield* remember({ logId: log.id, sessionId, cursor })
          attached.set(sessionId, cursor)
          pending.delete(sessionId)
          // Reinsert behind other due logs if this one still has a page.
          if ((yield* updates.latestCursor(sessionId)) > cursor) yield* enqueue(sessionId)
        },
        Effect.catchTags({
          ...storeFailures("TranscriptUpload.send"),
          SessionNotAttached: ({ sessionId }) =>
            Effect.sync(() => {
              attached.delete(sessionId)
              pending.delete(sessionId)
            }),
          SessionNotOnMachine: ({ sessionId }) =>
            Effect.sync(() => {
              attached.delete(sessionId)
              pending.delete(sessionId)
            })
        })
      )

      const drain = Effect.gen(function* () {
        let afterSessionId: SessionId | undefined
        do {
          const { sessions } = yield* rpcCall(
            client.ListTranscriptSessions(afterSessionId === undefined ? {} : { afterSessionId })
          )
          for (const session of sessions) yield* consider(session)
          afterSessionId =
            sessions.length === transcriptSessionPageSize ? sessions.at(-1)?.sessionId : undefined
        } while (afterSessionId !== undefined)
        return yield* serveFairly({
          name: "transcript worker",
          due: Effect.gen(function* () {
            // The stream may change an attachment while the snapshot or an
            // upload is in flight. Reconcile those ids before sending more.
            const snapshot = [...attachments]
            for (const [id, state] of snapshot) {
              yield* consider(state)
              if (attachments.get(id) === state) attachments.delete(id)
            }
            return [...pending]
          }),
          keyOf: (sessionId) => sessionId,
          run: send,
          changed
        })
      }).pipe(Effect.catchTags(storeFailures("TranscriptUpload.reconcile")))

      // Sample the change cursor before the snapshot. Replaying from there
      // also covers attachments made while the paged snapshot is loading.
      const watch = client.TranscriptAttachments({ afterCursor: log.headCursor ?? 0 }).pipe(
        Stream.catchDefect(() => Stream.fromEffect(rpcFailure())),
        Stream.runForEach((state) =>
          Effect.gen(function* () {
            attachments.set(state.sessionId, state)
            yield* changed.open
          })
        ),
        Effect.andThen(unconfirmed())
      )
      return yield* Effect.raceFirst(drain, watch)
    }, Effect.scoped)

    yield* Effect.gen(function* () {
      let failures = 0
      while (true) {
        const started = yield* Clock.currentTimeMillis
        yield* coordinator
          .manager(connected, { longLived: true })
          .pipe(
            Effect.catch((error) =>
              Effect.logDebug("Transcript upload connection ended", error._tag)
            )
          )
        if ((yield* Clock.currentTimeMillis) - started >= 30_000) failures = 0
        yield* Effect.sleep(retryDelay(++failures))
      }
    }).pipe(Effect.forkScoped)
  })
)
