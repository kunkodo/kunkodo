import {
  InvalidPermissionOption,
  PermissionAlreadyAnswered,
  PermissionOutcome,
  PermissionRequest,
  PermissionRequestId,
  PermissionRequestNotFound,
  SessionId,
  type SessionNotFound,
  type SessionUpdateEnvelope,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { makeSessionLog, ownTransaction } from "./SessionLog.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

const RequestJson = Schema.fromJsonString(PermissionRequest)
const OutcomeJson = Schema.fromJsonString(PermissionOutcome)

/** A permission request as stored: pending while `outcome` is null. */
export interface StoredPermissionRequest {
  readonly request: PermissionRequest
  readonly outcome: PermissionOutcome | null
  readonly createdAt: number
  readonly answeredAt: number | null
}

/** A cancelled request, and the `permission_resolved` to publish for it. */
export interface CancelledPermission {
  readonly requestId: PermissionRequestId
  readonly envelope: SessionUpdateEnvelope
}

// The ids are in the columns and in the request. A row where they differ is
// corrupt: answering it could answer some other request.
const PermissionRow = Schema.Struct({
  id: PermissionRequestId,
  sessionId: SessionId,
  request: RequestJson,
  outcome: Schema.NullOr(OutcomeJson),
  createdAt: Timestamp,
  answeredAt: Schema.NullOr(Timestamp)
}).check(
  Schema.makeFilter(
    (row) =>
      (row.id === row.request.id && row.sessionId === row.request.sessionId) ||
      "The request's ids must match its columns"
  )
)

// The caller's value as it is now, checked and copied without yielding, so
// that a later change to the object cannot reach the row, split a request's
// ids, or swap an answer after it was checked.
const snapshot = <S extends Schema.Codec<unknown, string>>(json: S, value: S["Type"]) =>
  Effect.fromResult(Schema.encodeResult(json)(value)).pipe(
    Effect.flatMap(Schema.decodeEffect(json))
  )

const cancelled: PermissionOutcome = { outcome: "cancelled" }

/**
 * Permission requests, in the Agent Manager's database. An answered request
 * keeps its row and its outcome.
 *
 * Recording a request and answering one each append their update to the
 * session's log in the same transaction, and return it to be published. As in
 * `UpdateLog`, they are committed when they return, and die if they are called
 * inside a transaction.
 */
export class PermissionStore extends Context.Service<
  PermissionStore,
  {
    /** Records a pending request and logs its `permission_request`. */
    record(
      request: PermissionRequest
    ): Effect.Effect<SessionUpdateEnvelope, SessionNotFound | StoreError>
    get(
      requestId: PermissionRequestId
    ): Effect.Effect<StoredPermissionRequest, PermissionRequestNotFound | StoreError>
    /** The session's pending requests, oldest first, without any that cannot be read. */
    listPending(sessionId: SessionId): Effect.Effect<ReadonlyArray<PermissionRequest>, StoreError>
    /**
     * Answers a pending request, once: the check and the write are one
     * transaction, so of two answers exactly one succeeds and the other fails
     * with `PermissionAlreadyAnswered`. A selection must name an option the
     * request offered. Logs a `permission_resolved`, and returns it with the
     * request, for routing the answer to its session.
     */
    resolve(
      requestId: PermissionRequestId,
      outcome: PermissionOutcome
    ): Effect.Effect<
      { readonly request: PermissionRequest; readonly envelope: SessionUpdateEnvelope },
      PermissionRequestNotFound | PermissionAlreadyAnswered | InvalidPermissionOption | StoreError
    >
    /**
     * Answers every pending request of the session `cancelled`, logs a
     * `permission_resolved` for each, and returns them oldest first. Works on
     * ids alone, so a corrupt request cannot keep a session from being
     * cancelled or recovered.
     */
    cancelPending(
      sessionId: SessionId
    ): Effect.Effect<ReadonlyArray<CancelledPermission>, StoreError>
  }
>()("kunkodo/agent-manager/PermissionStore") {
  static readonly layer = Layer.effect(
    PermissionStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const log = makeSessionLog(sql)
      const committed = ownTransaction(sql)

      const columns = sql`
        id, session_id AS "sessionId", request, outcome,
        created_at AS "createdAt", answered_at AS "answeredAt"
      `

      const insertPending = SqlSchema.void({
        Request: Schema.Struct({
          id: PermissionRequestId,
          sessionId: SessionId,
          request: RequestJson,
          createdAt: Timestamp
        }),
        execute: ({ id, sessionId, request, createdAt }) =>
          sql`
            INSERT INTO permission_requests (id, session_id, request, created_at)
            VALUES (${id}, ${sessionId}, ${request}, ${createdAt})
          `
      })

      const find = SqlSchema.findOneOption({
        Request: PermissionRequestId,
        Result: PermissionRow,
        execute: (id) => sql`SELECT ${columns} FROM permission_requests WHERE id = ${id}`
      })

      const findPending = SqlSchema.findAll({
        Request: SessionId,
        Result: Schema.Unknown,
        execute: (sessionId) =>
          sql`
            SELECT ${columns} FROM permission_requests
            WHERE session_id = ${sessionId} AND outcome IS NULL
            ORDER BY created_at, id
          `
      })

      const findPendingIds = SqlSchema.findAll({
        Request: SessionId,
        Result: Schema.Struct({ id: PermissionRequestId }),
        execute: (sessionId) =>
          sql`
            SELECT id FROM permission_requests
            WHERE session_id = ${sessionId} AND outcome IS NULL
            ORDER BY created_at, id
          `
      })

      const updateOutcome = SqlSchema.void({
        Request: Schema.Struct({
          id: PermissionRequestId,
          outcome: OutcomeJson,
          answeredAt: Timestamp
        }),
        execute: ({ id, outcome, answeredAt }) =>
          sql`
            UPDATE permission_requests SET outcome = ${outcome}, answered_at = ${answeredAt}
            WHERE id = ${id}
          `
      })

      // Runs in the caller's transaction, on a request it found pending.
      const answer = Effect.fnUntraced(function* (
        sessionId: SessionId,
        requestId: PermissionRequestId,
        outcome: PermissionOutcome,
        now: number
      ) {
        yield* updateOutcome({ id: requestId, outcome, answeredAt: now })
        return yield* log.appendExisting(
          sessionId,
          { sessionUpdate: "permission_resolved", requestId, outcome },
          now
        )
      })

      const insert = Effect.fnUntraced(function* (request: PermissionRequest) {
        const now = yield* Clock.currentTimeMillis
        // First, because it is what finds that the session does not exist.
        const envelope = yield* log.append(
          request.sessionId,
          { sessionUpdate: "permission_request", request },
          now
        )
        yield* insertPending({
          id: request.id,
          sessionId: request.sessionId,
          request,
          createdAt: now
        })
        return envelope
      }, committed)

      const record = Effect.fn("PermissionStore.record")(
        function* (request: PermissionRequest) {
          return yield* insert(yield* snapshot(RequestJson, request))
        },
        Effect.catchTags(storeFailures("PermissionStore.record"))
      )

      const get = Effect.fn("PermissionStore.get")(
        function* (requestId: PermissionRequestId) {
          const stored = yield* find(requestId)
          if (Option.isNone(stored)) return yield* new PermissionRequestNotFound({ requestId })
          const { request, outcome, createdAt, answeredAt } = stored.value
          const found: StoredPermissionRequest = { request, outcome, createdAt, answeredAt }
          return found
        },
        Effect.catchTags(storeFailures("PermissionStore.get"))
      )

      const listPending = Effect.fn("PermissionStore.listPending")(
        function* (sessionId: SessionId) {
          const rows = yield* findPending(sessionId)
          return (yield* readableRows("Permission request", PermissionRow)(rows)).map(
            (row) => row.request
          )
        },
        Effect.catchTags(storeFailures("PermissionStore.listPending"))
      )

      const answerOnce = Effect.fnUntraced(function* (
        requestId: PermissionRequestId,
        outcome: PermissionOutcome
      ) {
        const stored = yield* find(requestId)
        if (Option.isNone(stored)) return yield* new PermissionRequestNotFound({ requestId })
        const { request, outcome: answered } = stored.value
        if (answered !== null) return yield* new PermissionAlreadyAnswered({ requestId })
        if (
          outcome.outcome === "selected" &&
          !request.options.some((option) => option.optionId === outcome.optionId)
        ) {
          return yield* new InvalidPermissionOption({ requestId, optionId: outcome.optionId })
        }
        const now = yield* Clock.currentTimeMillis
        const envelope = yield* answer(request.sessionId, requestId, outcome, now)
        return { request, envelope }
      }, committed)

      const resolve = Effect.fn("PermissionStore.resolve")(
        function* (requestId: PermissionRequestId, outcome: PermissionOutcome) {
          return yield* answerOnce(requestId, yield* snapshot(OutcomeJson, outcome))
        },
        Effect.catchTags(storeFailures("PermissionStore.resolve"))
      )

      const cancelPending = Effect.fn("PermissionStore.cancelPending")(
        function* (sessionId: SessionId) {
          const pending = yield* findPendingIds(sessionId)
          const now = yield* Clock.currentTimeMillis
          return yield* Effect.forEach(pending, ({ id }) =>
            answer(sessionId, id, cancelled, now).pipe(
              Effect.map((envelope): CancelledPermission => ({ requestId: id, envelope }))
            )
          )
        },
        committed,
        Effect.catchTags(storeFailures("PermissionStore.cancelPending"))
      )

      return PermissionStore.of({ record, get, listPending, resolve, cancelPending })
    })
  )
}
