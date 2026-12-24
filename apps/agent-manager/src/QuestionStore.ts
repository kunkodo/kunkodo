import { TranscriptSignals } from "./TranscriptSignals.ts"
import {
  InvalidQuestionAnswer,
  QuestionAlreadyAnswered,
  QuestionOutcome,
  QuestionRequest,
  QuestionRequestId,
  QuestionRequestNotFound,
  SessionId,
  type SessionNotFound,
  SessionUpdateEnvelope,
  type StoreError
} from "@kunkodo/protocol"
import { Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { makeSessionLog, ownTransaction, snapshot } from "./SessionLog.ts"
import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"
import { readableRows, storeFailures } from "./StoreFailure.ts"

const RequestJson = Schema.fromJsonString(QuestionRequest)
const OutcomeJson = Schema.fromJsonString(QuestionOutcome)
const IndexEntry = Schema.Struct({
  id: QuestionRequestId,
  sessionId: SessionId,
  cursor: SessionUpdateEnvelope.fields.cursor
})
const QuestionRow = Schema.Struct({
  id: QuestionRequestId,
  sessionId: SessionId,
  resolved: Schema.NullOr(SessionUpdateEnvelope.fields.cursor),
  update: Schema.fromJsonString(
    Schema.Struct({
      sessionUpdate: Schema.Literal("question_request"),
      request: QuestionRequest
    })
  )
}).check(
  Schema.makeFilter(
    ({ id, sessionId, update }) =>
      (id === update.request.id && sessionId === update.request.sessionId) ||
      "The question's ids must match its index entry"
  )
)

const valid = ({ questions }: QuestionRequest, outcome: QuestionOutcome) =>
  outcome.outcome === "cancelled" ||
  (questions.length === outcome.answers.length &&
    questions.every(({ multiSelect, allowOther, options }, i) => {
      const answer = outcome.answers[i]
      if (!answer) return false
      const { selected, other } = answer
      return (
        (allowOther || other === undefined) &&
        (multiSelect || selected.length + Number(other !== undefined) === 1) &&
        selected.every((index) => index < options.length)
      )
    }))

/** An index into the log. Each change and its update commit together. */
export class QuestionStore extends Context.Service<
  QuestionStore,
  {
    record(
      request: QuestionRequest
    ): Effect.Effect<SessionUpdateEnvelope, SessionNotFound | StoreError>
    sessionOf(id: QuestionRequestId): Effect.Effect<SessionId, QuestionRequestNotFound | StoreError>
    listPending(sessionId: SessionId): Effect.Effect<ReadonlyArray<QuestionRequest>, StoreError>
    resolve(
      id: QuestionRequestId,
      outcome: QuestionOutcome
    ): Effect.Effect<
      SessionUpdateEnvelope,
      QuestionRequestNotFound | QuestionAlreadyAnswered | InvalidQuestionAnswer | StoreError
    >
    cancelPending(
      sessionId: SessionId
    ): Effect.Effect<ReadonlyArray<SessionUpdateEnvelope>, StoreError>
  }
>()("kunkodo/agent-manager/QuestionStore") {
  static readonly layer = Layer.effect(
    QuestionStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const committed = ownTransaction(sql)
      const log = makeSessionLog(
        sql,
        (yield* TranscriptSignals).appended,
        yield* workflowCoordinatorScope
      )
      const insert = SqlSchema.void({
        Request: IndexEntry,
        execute: ({ id, sessionId, cursor }) => sql`
          INSERT INTO question_requests (id, session_id, cursor)
          VALUES (${id}, ${sessionId}, ${cursor})
        `
      })
      const owner = SqlSchema.findOneOption({
        Request: QuestionRequestId,
        Result: Schema.Struct({ sessionId: SessionId }),
        execute: (id) =>
          sql`SELECT session_id AS "sessionId" FROM question_requests WHERE id = ${id}`
      })
      const rows = sql`
        SELECT q.id, q.session_id AS "sessionId", q.resolved, u.update_json AS "update"
        FROM question_requests q JOIN session_updates u USING (session_id, cursor)
      `
      const pending = SqlSchema.findAll({
        Request: SessionId,
        Result: Schema.Unknown,
        execute: (sessionId) =>
          sql`${rows} WHERE q.session_id = ${sessionId} AND q.resolved IS NULL ORDER BY q.cursor`
      })
      const find = SqlSchema.findOneOption({
        Request: QuestionRequestId,
        Result: QuestionRow,
        execute: (id) => sql`${rows} WHERE q.id = ${id}`
      })

      const insertRequest = Effect.fnUntraced(function* (request: QuestionRequest) {
        const envelope = yield* log.append(
          request.sessionId,
          { sessionUpdate: "question_request", request },
          yield* Clock.currentTimeMillis
        )
        yield* insert({ id: request.id, sessionId: request.sessionId, cursor: envelope.cursor })
        return envelope
      }, committed)

      const record = Effect.fn("QuestionStore.record")(
        function* (request: QuestionRequest) {
          return yield* insertRequest(yield* snapshot(RequestJson, request))
        },
        Effect.catchTags(storeFailures("QuestionStore.record"))
      )

      const sessionOf = Effect.fn("QuestionStore.sessionOf")(
        function* (requestId: QuestionRequestId) {
          const found = yield* owner(requestId)
          if (Option.isNone(found)) return yield* new QuestionRequestNotFound({ requestId })
          return found.value.sessionId
        },
        Effect.catchTags(storeFailures("QuestionStore.sessionOf"))
      )

      const listPending = Effect.fn("QuestionStore.listPending")(
        function* (sessionId: SessionId) {
          const found = yield* readableRows(
            "Question request",
            QuestionRow
          )(yield* pending(sessionId))
          return found.map(({ update }) => update.request)
        },
        Effect.catchTags(storeFailures("QuestionStore.listPending"))
      )

      const answerOnce = Effect.fnUntraced(function* (
        requestId: QuestionRequestId,
        outcome: QuestionOutcome
      ) {
        const found = yield* find(requestId)
        if (Option.isNone(found)) return yield* new QuestionRequestNotFound({ requestId })
        const { resolved, sessionId, update } = found.value
        if (resolved !== null) return yield* new QuestionAlreadyAnswered({ requestId })
        if (!valid(update.request, outcome)) return yield* new InvalidQuestionAnswer({ requestId })
        return yield* log.answerQuestion(
          sessionId,
          requestId,
          outcome,
          yield* Clock.currentTimeMillis
        )
      }, committed)

      const resolve = Effect.fn("QuestionStore.resolve")(
        function* (requestId: QuestionRequestId, outcome: QuestionOutcome) {
          return yield* answerOnce(requestId, yield* snapshot(OutcomeJson, outcome))
        },
        Effect.catchTags(storeFailures("QuestionStore.resolve"))
      )

      const cancelPending = Effect.fn("QuestionStore.cancelPending")(
        function* (sessionId: SessionId) {
          return yield* log.cancelQuestions(sessionId, yield* Clock.currentTimeMillis)
        },
        committed,
        Effect.catchTags(storeFailures("QuestionStore.cancelPending"))
      )

      return QuestionStore.of({ record, sessionOf, listPending, resolve, cancelPending })
    })
  )
}
