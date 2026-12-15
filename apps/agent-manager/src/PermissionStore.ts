import {
  InvalidPermissionOption,
  PermissionAlreadyAnswered,
  PermissionOutcome,
  PermissionRequest,
  PermissionRequestId,
  PermissionRequestNotFound,
  SessionId,
  SessionNotFound,
  type StoreError,
  Timestamp
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { storeFailures } from "./StoreFailure.ts"

/** A permission request as stored: pending while `outcome` is null. */
export const StoredPermissionRequest = Schema.Struct({
  request: Schema.fromJsonString(PermissionRequest),
  outcome: Schema.NullOr(Schema.fromJsonString(PermissionOutcome)),
  createdAt: Timestamp,
  answeredAt: Schema.NullOr(Timestamp)
})
export type StoredPermissionRequest = typeof StoredPermissionRequest.Type

const PendingRow = Schema.Struct({ request: Schema.fromJsonString(PermissionRequest) })

const cancelled: PermissionOutcome = { outcome: "cancelled" }

/**
 * Permission requests, in the Agent Manager's database. An answered request
 * keeps its row and its outcome.
 */
export class PermissionStore extends Context.Service<
  PermissionStore,
  {
    /** Records a pending request on its session. */
    record(request: PermissionRequest): Effect.Effect<void, SessionNotFound | StoreError>
    get(
      requestId: PermissionRequestId
    ): Effect.Effect<StoredPermissionRequest, PermissionRequestNotFound | StoreError>
    /** The session's pending requests, oldest first. */
    listPending(sessionId: SessionId): Effect.Effect<ReadonlyArray<PermissionRequest>, StoreError>
    /**
     * Answers a pending request, once: the check and the write are one
     * transaction, so of two answers exactly one succeeds and the other fails
     * with `PermissionAlreadyAnswered`. A selection must name an option the
     * request offered. Returns the request, for routing the answer to its
     * session.
     */
    resolve(
      requestId: PermissionRequestId,
      outcome: PermissionOutcome
    ): Effect.Effect<
      PermissionRequest,
      PermissionRequestNotFound | PermissionAlreadyAnswered | InvalidPermissionOption | StoreError
    >
    /**
     * Answers every pending request of the session `cancelled`, and returns
     * them, oldest first.
     */
    cancelPending(sessionId: SessionId): Effect.Effect<ReadonlyArray<PermissionRequest>, StoreError>
  }
>()("kunkodo/agent-manager/PermissionStore") {
  static readonly layer = Layer.effect(
    PermissionStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      // Inserts nothing when the session does not exist.
      const insertPending = SqlSchema.findOneOption({
        Request: Schema.Struct({
          id: PermissionRequestId,
          sessionId: SessionId,
          request: Schema.fromJsonString(PermissionRequest),
          createdAt: Timestamp
        }),
        Result: Schema.Struct({ id: PermissionRequestId }),
        execute: ({ id, sessionId, request, createdAt }) =>
          sql`
            INSERT INTO permission_requests (id, session_id, request, created_at)
            SELECT ${id}, s.id, ${request}, ${createdAt}
            FROM sessions s
            WHERE s.id = ${sessionId}
            RETURNING id
          `
      })

      const find = SqlSchema.findOneOption({
        Request: PermissionRequestId,
        Result: StoredPermissionRequest,
        execute: (id) =>
          sql`
            SELECT request, outcome, created_at AS "createdAt", answered_at AS "answeredAt"
            FROM permission_requests WHERE id = ${id}
          `
      })

      const findPending = SqlSchema.findAll({
        Request: SessionId,
        Result: PendingRow,
        execute: (sessionId) =>
          sql`
            SELECT request FROM permission_requests
            WHERE session_id = ${sessionId} AND outcome IS NULL
            ORDER BY created_at, id
          `
      })

      const answer = SqlSchema.void({
        Request: Schema.Struct({
          id: PermissionRequestId,
          outcome: Schema.fromJsonString(PermissionOutcome),
          answeredAt: Timestamp
        }),
        execute: ({ id, outcome, answeredAt }) =>
          sql`
            UPDATE permission_requests SET outcome = ${outcome}, answered_at = ${answeredAt}
            WHERE id = ${id} AND outcome IS NULL
          `
      })

      const answerPending = SqlSchema.void({
        Request: Schema.Struct({
          sessionId: SessionId,
          outcome: Schema.fromJsonString(PermissionOutcome),
          answeredAt: Timestamp
        }),
        execute: ({ sessionId, outcome, answeredAt }) =>
          sql`
            UPDATE permission_requests SET outcome = ${outcome}, answered_at = ${answeredAt}
            WHERE session_id = ${sessionId} AND outcome IS NULL
          `
      })

      const record = Effect.fn("PermissionStore.record")(
        function* (request: PermissionRequest) {
          const inserted = yield* insertPending({
            id: request.id,
            sessionId: request.sessionId,
            request,
            createdAt: yield* Clock.currentTimeMillis
          })
          if (Option.isNone(inserted)) {
            return yield* new SessionNotFound({ sessionId: request.sessionId })
          }
        },
        Effect.catchTags(storeFailures("PermissionStore.record"))
      )

      const get = Effect.fn("PermissionStore.get")(
        function* (requestId: PermissionRequestId) {
          const stored = yield* find(requestId)
          if (Option.isNone(stored)) return yield* new PermissionRequestNotFound({ requestId })
          return stored.value
        },
        Effect.catchTags(storeFailures("PermissionStore.get"))
      )

      const listPending = Effect.fn("PermissionStore.listPending")(
        function* (sessionId: SessionId) {
          return (yield* findPending(sessionId)).map((row) => row.request)
        },
        Effect.catchTags(storeFailures("PermissionStore.listPending"))
      )

      const resolve = Effect.fn("PermissionStore.resolve")(
        function* (requestId: PermissionRequestId, outcome: PermissionOutcome) {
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
          yield* answer({ id: requestId, outcome, answeredAt: yield* Clock.currentTimeMillis })
          return request
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("PermissionStore.resolve"))
      )

      const cancelPending = Effect.fn("PermissionStore.cancelPending")(
        function* (sessionId: SessionId) {
          const pending = yield* findPending(sessionId)
          if (pending.length === 0) return []
          yield* answerPending({
            sessionId,
            outcome: cancelled,
            answeredAt: yield* Clock.currentTimeMillis
          })
          return pending.map((row) => row.request)
        },
        sql.withTransaction,
        Effect.catchTags(storeFailures("PermissionStore.cancelPending"))
      )

      return PermissionStore.of({ record, get, listPending, resolve, cancelPending })
    })
  )
}
