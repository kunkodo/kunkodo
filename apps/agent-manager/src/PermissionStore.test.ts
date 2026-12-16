import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import {
  type PermissionOutcome,
  type PermissionRequest,
  type PermissionRequestId,
  type SessionId,
  ToolCallId
} from "@kunkodo/protocol"
import { Effect, Result } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { PermissionStore } from "./PermissionStore.ts"
import type { CancelledPermission } from "./SessionLog.ts"
import {
  errorFields,
  interleaved,
  meanwhile,
  refuse,
  seedProject,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./test/TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const start = 1_800_000_000_000

// A request to run a command, offering "allow", "always" and "reject".
const makeRequest = (id: PermissionRequestId, sessionId: SessionId): PermissionRequest => ({
  id,
  sessionId,
  title: "Run pnpm test",
  description: "In the session's worktree",
  subject: {
    type: "tool_call",
    toolCall: {
      toolCallId: ToolCallId.make("tool_1"),
      title: "pnpm test",
      kind: "execute",
      rawInput: { command: ["pnpm", "test"] }
    }
  },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" }
  ]
})

const seedRequest = Effect.fn("seedRequest")(function* (sessionId: SessionId) {
  const ids = yield* IdGenerator
  const permissions = yield* PermissionStore
  const request = makeRequest(yield* ids.permissionRequestId, sessionId)
  return yield* permissions.record(request).pipe(Effect.as(request))
})

const seedSessionOnProject = Effect.gen(function* () {
  const project = yield* seedProject()
  return yield* seedSession(project.id)
})

layer(TestStores, { buildPerTest: true })("PermissionStore", (it) => {
  it.effect("records a pending request and lists a session's pending requests oldest first", () =>
    Effect.gen(function* () {
      const permissions = yield* PermissionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const other = yield* seedSession(project.id)
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [])
      yield* TestClock.setTime(start)

      const first = yield* seedRequest(session.id)
      yield* TestClock.adjust("1 second")
      const second = yield* seedRequest(session.id)
      const elsewhere = yield* seedRequest(other.id)

      assert.deepStrictEqual(yield* permissions.listPending(session.id), [first, second])
      assert.deepStrictEqual(yield* permissions.listPending(other.id), [elsewhere])
      assert.deepStrictEqual(yield* permissions.get(first.id), {
        request: first,
        outcome: null,
        createdAt: start,
        answeredAt: null
      })
    })
  )

  it.effect("fails with SessionNotFound when the request's session does not exist", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessionId = yield* ids.sessionId

      const error = yield* Effect.flip(seedRequest(sessionId))

      assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId })
    })
  )

  it.effect("answers a request with one of its options, takes it off the list and logs it", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const permissions = yield* PermissionStore
      const session = yield* seedSessionOnProject
      yield* TestClock.setTime(start)
      const request = yield* seedRequest(session.id)
      const stillPending = yield* seedRequest(session.id)
      yield* TestClock.adjust("5 seconds")

      const resolved = yield* permissions.resolve(request.id, {
        outcome: "selected",
        optionId: "always"
      })

      // The request comes back, so the answer can be routed to its session.
      assert.deepStrictEqual(resolved, {
        request,
        envelope: {
          cursor: 3,
          timestamp: start + 5000,
          update: {
            sessionUpdate: "permission_resolved",
            requestId: request.id,
            outcome: { outcome: "selected", optionId: "always" }
          }
        }
      })
      // The log tells the whole story, in order.
      assert.deepStrictEqual(
        (yield* log.read(session.id, { limit: 10 })).map(({ update }) => update),
        [
          { sessionUpdate: "permission_request", request },
          { sessionUpdate: "permission_request", request: stillPending },
          resolved.envelope.update
        ]
      )
      assert.deepStrictEqual(yield* permissions.get(request.id), {
        request,
        outcome: { outcome: "selected", optionId: "always" },
        createdAt: start,
        answeredAt: start + 5000
      })
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [stillPending])
    })
  )

  it.effect("refuses a second answer, and keeps the first", () =>
    Effect.gen(function* () {
      const permissions = yield* PermissionStore
      const session = yield* seedSessionOnProject
      const request = yield* seedRequest(session.id)
      yield* permissions.resolve(request.id, { outcome: "selected", optionId: "allow" })

      for (const again of [
        { outcome: "selected", optionId: "reject" },
        { outcome: "selected", optionId: "allow" },
        { outcome: "cancelled" }
      ] as const) {
        const error = yield* Effect.flip(permissions.resolve(request.id, again))
        assert.deepStrictEqual(errorFields(error), {
          _tag: "PermissionAlreadyAnswered",
          requestId: request.id
        })
      }
      assert.deepStrictEqual((yield* permissions.get(request.id)).outcome, {
        outcome: "selected",
        optionId: "allow"
      })
    })
  )

  it.effect("lets exactly one of many answers sent at once succeed", () =>
    Effect.gen(function* () {
      const permissions = yield* PermissionStore
      const session = yield* seedSessionOnProject
      const request = yield* seedRequest(session.id)
      const answers = ["allow", "always", "reject", "allow", "reject", "always"]

      const results = yield* interleaved(
        answers.map((optionId) =>
          Effect.result(permissions.resolve(request.id, { outcome: "selected", optionId })).pipe(
            Effect.map((result) => ({ optionId, result }))
          )
        )
      )

      const won = results.filter(({ result }) => Result.isSuccess(result))
      assert.strictEqual(won.length, 1)
      for (const { result } of results) {
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "PermissionAlreadyAnswered")
        }
      }
      // What is stored is the answer that won.
      const stored = (yield* permissions.get(request.id)).outcome
      assert.deepStrictEqual(
        stored,
        won.map(({ optionId }) => ({ outcome: "selected" as const, optionId }))[0]
      )
    })
  )

  it.effect("refuses an option the request did not offer, and leaves it pending", () =>
    Effect.gen(function* () {
      const permissions = yield* PermissionStore
      const session = yield* seedSessionOnProject
      const request = yield* seedRequest(session.id)

      const error = yield* Effect.flip(
        permissions.resolve(request.id, { outcome: "selected", optionId: "sudo" })
      )

      assert.deepStrictEqual(errorFields(error), {
        _tag: "InvalidPermissionOption",
        requestId: request.id,
        optionId: "sudo"
      })
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [request])
      // It can still be answered properly.
      yield* permissions.resolve(request.id, { outcome: "selected", optionId: "reject" })
    })
  )

  it.effect("fails with PermissionRequestNotFound for a request that does not exist", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const permissions = yield* PermissionStore
      const requestId = yield* ids.permissionRequestId

      const notFound = { _tag: "PermissionRequestNotFound", requestId }
      assert.deepStrictEqual(errorFields(yield* Effect.flip(permissions.get(requestId))), notFound)
      assert.deepStrictEqual(
        errorFields(yield* Effect.flip(permissions.resolve(requestId, { outcome: "cancelled" }))),
        notFound
      )
    })
  )

  it.effect("cancels every pending request of one session, and only those, and logs each", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const permissions = yield* PermissionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const other = yield* seedSession(project.id)
      yield* TestClock.setTime(start)
      const answered = yield* seedRequest(session.id)
      yield* permissions.resolve(answered.id, { outcome: "selected", optionId: "allow" })
      const first = yield* seedRequest(session.id)
      yield* TestClock.adjust("1 second")
      const second = yield* seedRequest(session.id)
      const elsewhere = yield* seedRequest(other.id)
      yield* TestClock.adjust("1 second")

      const cancelled = yield* permissions.cancelPending(session.id)

      const expected = [first, second].map(({ id }, i): CancelledPermission => ({
        requestId: id,
        envelope: {
          cursor: 5 + i,
          timestamp: start + 2000,
          update: {
            sessionUpdate: "permission_resolved",
            requestId: id,
            outcome: { outcome: "cancelled" }
          }
        }
      }))
      assert.deepStrictEqual(cancelled, expected)
      assert.deepStrictEqual(
        yield* log.read(session.id, { afterCursor: 4, limit: 10 }),
        cancelled.map(({ envelope }) => envelope)
      )
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [])
      for (const request of [first, second]) {
        const stored = yield* permissions.get(request.id)
        assert.deepStrictEqual(stored.outcome, { outcome: "cancelled" })
        assert.strictEqual(stored.answeredAt, start + 2000)
        // A cancelled request is answered: a late answer is refused.
        const late = yield* Effect.flip(
          permissions.resolve(request.id, { outcome: "selected", optionId: "allow" })
        )
        assert.strictEqual(late._tag, "PermissionAlreadyAnswered")
      }
      // The earlier answer and the other session's request are untouched.
      assert.deepStrictEqual(yield* permissions.get(answered.id), {
        request: answered,
        outcome: { outcome: "selected", optionId: "allow" },
        createdAt: start,
        answeredAt: start
      })
      assert.deepStrictEqual(yield* permissions.listPending(other.id), [elsewhere])
      // Nothing left to cancel.
      assert.deepStrictEqual(yield* permissions.cancelPending(session.id), [])
    })
  )

  it.effect("records the request, and its ids, as they were when it was called", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const permissions = yield* PermissionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const other = yield* seedSession(project.id)
      const original = makeRequest(yield* ids.permissionRequestId, session.id)
      const request = { ...original }
      const otherId = yield* ids.permissionRequestId

      const [envelope] = yield* meanwhile(permissions.record(request), {
        before: "INSERT INTO session_updates",
        other: Effect.sync(() =>
          Object.assign(request, { id: otherId, sessionId: other.id, title: "Run rm -rf" })
        )
      })

      assert.deepStrictEqual(envelope.update, {
        sessionUpdate: "permission_request",
        request: original
      })
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [original])
      assert.deepStrictEqual((yield* permissions.get(original.id)).request, original)
      assert.strictEqual(yield* log.latestCursor(other.id), 0)
    })
  )

  it.effect("records the answer as it was when it was checked", () =>
    Effect.gen(function* () {
      const permissions = yield* PermissionStore
      const session = yield* seedSessionOnProject
      const { id } = yield* seedRequest(session.id)
      const outcome = { outcome: "selected" as const, optionId: "reject" }

      const [{ envelope }] = yield* meanwhile(permissions.resolve(id, outcome), {
        before: "UPDATE permission_requests",
        other: Effect.sync(() => Object.assign(outcome, { optionId: "always" }))
      })

      const rejected: PermissionOutcome = { outcome: "selected", optionId: "reject" }
      assert.deepStrictEqual((yield* permissions.get(id)).outcome, rejected)
      assert.deepStrictEqual(envelope.update, {
        sessionUpdate: "permission_resolved",
        requestId: id,
        outcome: rejected
      })
    })
  )

  it.effect("rejects an invalid request before writing anything", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const permissions = yield* PermissionStore
      const log = yield* UpdateLog
      const session = yield* seedSessionOnProject
      const request = { ...makeRequest(yield* ids.permissionRequestId, session.id), title: "" }

      const error = yield* Effect.flip(permissions.record(request))

      assert.strictEqual(error._tag, "StoreError")
      assert.strictEqual(error.message, "PermissionStore.record: a value did not match its schema")
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [])
      assert.strictEqual(yield* log.latestCursor(session.id), 0)
    })
  )

  it.effect(
    "treats a row whose ids are not its request's as corrupt, and can still cancel it",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdGenerator
        const permissions = yield* PermissionStore
        const sql = yield* SqlClient.SqlClient
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        const other = yield* seedSession(project.id)
        const request = yield* seedRequest(session.id)
        const movedId = yield* ids.permissionRequestId

        for (const [id, sessionId] of [
          [movedId, session.id],
          [request.id, other.id]
        ] as const) {
          yield* sql`UPDATE permission_requests SET id = ${id}, session_id = ${sessionId}`
          for (const attempt of [
            Effect.asVoid(permissions.get(id)),
            Effect.asVoid(permissions.resolve(id, { outcome: "selected", optionId: "allow" }))
          ]) {
            const error = yield* Effect.flip(attempt)
            assert.strictEqual(error._tag, "StoreError")
          }
        }

        const readable = yield* seedRequest(other.id)
        assert.deepStrictEqual(yield* permissions.listPending(other.id), [readable])

        const cancelled = yield* permissions.cancelPending(other.id)
        assert.deepStrictEqual(
          cancelled.map(({ requestId }) => requestId),
          [request.id, readable.id]
        )
      })
  )

  it.effect("neither records nor answers a request it cannot log", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const permissions = yield* PermissionStore
      const log = yield* UpdateLog
      const session = yield* seedSessionOnProject
      const first = yield* seedRequest(session.id)
      const second = yield* seedRequest(session.id)
      const before = yield* log.read(session.id, { limit: 10 })
      yield* refuse(
        `INSERT ON session_updates WHEN NEW.update_json LIKE '%permission_resolved%${second.id}%'`
      )

      // The first is answered before the second fails. Neither sticks.
      const cancel = yield* Effect.flip(permissions.cancelPending(session.id))
      const resolve = yield* Effect.flip(
        permissions.resolve(second.id, { outcome: "selected", optionId: "allow" })
      )
      assert.deepStrictEqual([cancel._tag, resolve._tag], ["StoreError", "StoreError"])
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [first, second])

      // The other way round: a request that cannot be recorded is not logged.
      const sql = yield* SqlClient.SqlClient
      yield* sql`DROP TRIGGER refused`
      yield* refuse("INSERT ON permission_requests")
      const record = yield* Effect.flip(
        permissions.record(makeRequest(yield* ids.permissionRequestId, session.id))
      )
      assert.strictEqual(record._tag, "StoreError")
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), before)
    })
  )

  it.effect("turns a database failure into a StoreError, not a defect", () =>
    Effect.gen(function* () {
      const permissions = yield* PermissionStore
      const session = yield* seedSessionOnProject
      const request = yield* seedRequest(session.id)

      // The same request id again breaks the primary key.
      const error = yield* Effect.flip(permissions.record(request))

      assert.strictEqual(error._tag, "StoreError")
      assert.strictEqual(error.message, "PermissionStore.record: database error (ConstraintError)")
      assert.deepStrictEqual(yield* permissions.listPending(session.id), [request])
    })
  )
})

layer(NodeServices.layer)("PermissionStore on disk", (it) => {
  it.effect("keeps pending and answered requests across closing and reopening", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir

      const [session, pending, answered] = yield* Effect.gen(function* () {
        const permissions = yield* PermissionStore
        const seeded = yield* seedSessionOnProject
        const first = yield* seedRequest(seeded.id)
        const second = yield* seedRequest(seeded.id)
        yield* permissions.resolve(second.id, { outcome: "selected", optionId: "reject" })
        return [seeded, first, second] as const
      }).pipe(Effect.provide(storesAt(dataDir)))

      yield* Effect.gen(function* () {
        const permissions = yield* PermissionStore
        assert.deepStrictEqual(yield* permissions.listPending(session.id), [pending])
        assert.deepStrictEqual((yield* permissions.get(answered.id)).outcome, {
          outcome: "selected",
          optionId: "reject"
        })
        // Still answered: the new process refuses a second answer too.
        const again = yield* Effect.flip(
          permissions.resolve(answered.id, { outcome: "selected", optionId: "allow" })
        )
        assert.strictEqual(again._tag, "PermissionAlreadyAnswered")
        // And the request that was pending can still be answered.
        assert.deepStrictEqual(
          (yield* permissions.resolve(pending.id, { outcome: "cancelled" })).request,
          pending
        )
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )
})
