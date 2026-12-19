import { assert, layer } from "@effect/vitest"
import { type QuestionRequest, ToolCallId } from "@kunkodo/protocol"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { IdGenerator } from "./IdGenerator.ts"
import { QuestionStore } from "./QuestionStore.ts"
import { SessionStore } from "./SessionStore.ts"
import { allow, refuse, seedProject, seedSession, TestStores } from "./test/TestStores.ts"

const example = Effect.gen(function* () {
  const ids = yield* IdGenerator
  const { id: sessionId } = yield* seedSession((yield* seedProject()).id)
  const options = [
    { label: "One", description: "" },
    { label: "Two", description: "" }
  ]
  const request: QuestionRequest = {
    id: yield* ids.questionRequestId,
    sessionId,
    toolCallId: ToolCallId.make("tool"),
    questions: [
      { header: "First", question: "Which?", options, multiSelect: false, allowOther: false },
      { header: "Second", question: "What else?", options, multiSelect: true, allowOther: true }
    ]
  }
  return request
})

layer(TestStores, { buildPerTest: true })("QuestionStore", (it) => {
  it.effect("checks the batch against the request and changes the summary once per write", () =>
    Effect.gen(function* () {
      const store = yield* QuestionStore
      const sessions = yield* SessionStore
      const request = yield* example
      const { id, sessionId } = request
      const missing = yield* Effect.flip(store.sessionOf(id))
      assert.strictEqual(missing._tag, "QuestionRequestNotFound")
      const before = yield* sessions.listRevision
      yield* store.record(request)
      const first = { selected: [0] }
      const second = { selected: [0, 1], other: "Three" }
      for (const answers of [
        [first],
        [second, first],
        [{ selected: [0, 1] }, first],
        [{ selected: [], other: "no" }, first],
        [first, { selected: [2] }],
        [first, first, first]
      ] as const) {
        const invalid = yield* Effect.flip(store.resolve(id, { outcome: "answered", answers }))
        assert.strictEqual(invalid._tag, "InvalidQuestionAnswer")
      }
      assert.deepStrictEqual(yield* store.listPending(sessionId), [request])
      const changed = Effect.fnUntraced(function* (afterRevision: number) {
        return (yield* sessions.listChanged({ afterRevision, limit: 2 })).sessions.map(
          (r) => r.session.pendingQuestions
        )
      })
      assert.deepStrictEqual(yield* changed(before), [1])
      const revision = yield* sessions.listRevision
      assert.strictEqual(revision, before + 1)
      const outcome = { outcome: "answered", answers: [first, second] } as const
      yield* refuse("UPDATE ON question_requests")
      assert.strictEqual((yield* Effect.flip(store.resolve(id, outcome)))._tag, "StoreError")
      yield* allow
      assert.deepStrictEqual(yield* changed(revision), [])
      const resolved = yield* store.resolve(id, outcome)
      assert.strictEqual(resolved.cursor, 2)
      assert.deepStrictEqual(resolved.update, {
        sessionUpdate: "question_resolved",
        requestId: id,
        outcome
      })
      assert.deepStrictEqual(yield* changed(revision), [0])
      assert.deepStrictEqual(yield* store.listPending(sessionId), [])
    })
  )

  it.effect("skips a corrupt request in the list but cancels it by id", () =>
    Effect.gen(function* () {
      const store = yield* QuestionStore
      const ids = yield* IdGenerator
      const sql = yield* SqlClient.SqlClient
      const request = yield* example
      const next = { ...request, id: yield* ids.questionRequestId }
      yield* store.record(request)
      yield* store.record(next)
      yield* sql`UPDATE session_updates SET update_json = 'corrupt' WHERE cursor = 1`
      assert.deepStrictEqual(yield* store.listPending(request.sessionId), [next])
      const updates = yield* store.cancelPending(request.sessionId)
      assert.deepStrictEqual(
        updates.map((e) => e.update),
        [request, next].map(
          ({ id }) =>
            ({
              sessionUpdate: "question_resolved",
              requestId: id,
              outcome: { outcome: "cancelled" }
            }) as const
        )
      )
    })
  )
})
