import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import {
  MessageId,
  PlanId,
  SessionUpdate,
  type SessionUpdateEnvelope,
  ToolCallId
} from "@kunkodo/protocol"
import { Array as Arr, Effect, Schema } from "effect"
import { SqlClient, SqlSchema } from "effect/sql"
import { TestClock } from "effect/testing"
import { IdGenerator } from "./IdGenerator.ts"
import { SessionStore } from "./SessionStore.ts"
import {
  errorFields,
  interleaved,
  seedProject,
  seedSession,
  storesAt,
  tempDataDir,
  TestStores
} from "./TestStores.ts"
import { UpdateLog } from "./UpdateLog.ts"

const start = 1_800_000_000_000

const text = (value: string) => ({ type: "text", text: value }) as const

const chunk = (value: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  messageId: MessageId.make("msg_1"),
  content: text(value)
})

const cursors = (envelopes: ReadonlyArray<SessionUpdateEnvelope>) =>
  envelopes.map((envelope) => envelope.cursor)

// What is in the `update_json` column, parsed but not decoded.
const storedUpdates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ update: Schema.fromJsonString(Schema.Json) }),
    execute: () =>
      sql`SELECT update_json AS "update" FROM session_updates ORDER BY session_id, cursor`
  })
  return (yield* rows(undefined)).map((row) => row.update)
})

layer(TestStores, { buildPerTest: true })("UpdateLog", (it) => {
  it.effect("gives each update the session's next cursor, from one, and the clock's time", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      assert.strictEqual(yield* log.latestCursor(session.id), 0)
      yield* TestClock.setTime(start)

      const first = yield* log.append(session.id, chunk("a"))
      yield* TestClock.adjust("1 second")
      const second = yield* log.append(session.id, chunk("b"))
      const third = yield* log.append(session.id, chunk("c"))

      assert.deepStrictEqual(first, { cursor: 1, timestamp: start, update: chunk("a") })
      assert.deepStrictEqual(second, { cursor: 2, timestamp: start + 1000, update: chunk("b") })
      assert.deepStrictEqual(third, { cursor: 3, timestamp: start + 1000, update: chunk("c") })
      assert.strictEqual(yield* log.latestCursor(session.id), 3)
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [first, second, third])
    })
  )

  it.effect("counts each session's cursors separately", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const one = yield* seedSession(project.id)
      const two = yield* seedSession(project.id)

      yield* log.append(one.id, chunk("one a"))
      yield* log.append(two.id, chunk("two a"))
      yield* log.append(one.id, chunk("one b"))

      assert.deepStrictEqual(
        (yield* log.read(one.id, { limit: 10 })).map(({ cursor, update }) => [cursor, update]),
        [
          [1, chunk("one a")],
          [2, chunk("one b")]
        ]
      )
      assert.deepStrictEqual(
        (yield* log.read(two.id, { limit: 10 })).map(({ cursor, update }) => [cursor, update]),
        [[1, chunk("two a")]]
      )
      assert.strictEqual(yield* log.latestCursor(two.id), 1)
      const sessions = yield* SessionStore
      assert.deepStrictEqual(yield* sessions.list({ projectId: project.id }), [
        { ...one, headCursor: 2 },
        { ...two, headCursor: 1 }
      ])
    })
  )

  it.effect("keeps cursors gapless and in order when many appends run at once", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const one = yield* seedSession(project.id)
      const two = yield* seedSession(project.id)
      const count = 150

      // Three hundred appends, interleaved across two sessions, all at once.
      const appended = yield* interleaved(
        Arr.range(1, count * 2).map((n) => {
          const session = n % 2 === 0 ? one : two
          return log
            .append(session.id, chunk(String(n)))
            .pipe(Effect.map((envelope) => ({ sessionId: session.id, n, envelope })))
        })
      )

      for (const session of [one, two]) {
        const returned = appended.filter((entry) => entry.sessionId === session.id)
        // Every append got its own cursor, and together they are 1 to count.
        assert.deepStrictEqual(
          returned.map((entry) => entry.envelope.cursor).toSorted((a, b) => a - b),
          Arr.range(1, count)
        )

        const stored = yield* log.read(session.id, { limit: count * 2 })
        assert.deepStrictEqual(cursors(stored), Arr.range(1, count))
        assert.strictEqual(yield* log.latestCursor(session.id), count)
        // The log holds, at each cursor, the update whose append returned it.
        const byCursor = new Map(returned.map((entry) => [entry.envelope.cursor, entry.n]))
        for (const envelope of stored) {
          assert.deepStrictEqual(envelope.update, chunk(String(byCursor.get(envelope.cursor))))
        }
      }
    })
  )

  it.effect("reads a range after a cursor, in order, up to a limit", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      for (const n of Arr.range(1, 7)) yield* log.append(session.id, chunk(String(n)))

      assert.deepStrictEqual(cursors(yield* log.read(session.id, { limit: 3 })), [1, 2, 3])
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 0, limit: 3 })),
        [1, 2, 3]
      )
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 3, limit: 3 })),
        [4, 5, 6]
      )
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 6, limit: 3 })),
        [7]
      )
      assert.deepStrictEqual(cursors(yield* log.read(session.id, { afterCursor: 7, limit: 3 })), [])
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 99, limit: 3 })),
        []
      )
      assert.deepStrictEqual(
        cursors(yield* log.read(session.id, { afterCursor: 2, limit: 100 })),
        [3, 4, 5, 6, 7]
      )

      // Paging by the last cursor read walks the whole log, once.
      const pages: Array<number> = []
      let after = 0
      while (true) {
        const page = yield* log.read(session.id, { afterCursor: after, limit: 2 })
        const last = page.at(-1)
        if (last === undefined) break
        pages.push(...cursors(page))
        after = last.cursor
      }
      assert.deepStrictEqual(pages, [1, 2, 3, 4, 5, 6, 7])
    })
  )

  it.effect("reports the log head even for a limited or empty catch-up page", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id } = yield* seedSession(project.id)
      const missing = yield* ids.sessionId
      const error = yield* Effect.flip(log.readPage(missing, { limit: 1 }))
      assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId: missing })
      assert.deepStrictEqual(yield* log.readPage(id, { limit: 1 }), { updates: [], headCursor: 0 })
      yield* log.append(id, chunk("a"))
      const second = yield* log.append(id, chunk("b"))
      yield* log.append(id, chunk("c"))
      assert.deepStrictEqual(yield* log.readPage(id, { afterCursor: 1, limit: 1 }), {
        updates: [second],
        headCursor: 3
      })
      assert.deepStrictEqual(yield* log.readPage(id, { afterCursor: 3, limit: 1 }), {
        updates: [],
        headCursor: 3
      })
    })
  )

  it.effect("reads nothing for a session with no updates, or no such session", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const missing = yield* ids.sessionId

      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [])
      assert.deepStrictEqual(yield* log.read(missing, { limit: 10 }), [])
      assert.strictEqual(yield* log.latestCursor(missing), 0)
    })
  )

  it.effect("refuses a limit or a cursor that is not a whole number in range", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      for (const options of [{ limit: 0 }, { limit: 1.5 }, { afterCursor: -1, limit: 10 }]) {
        const error = yield* Effect.flip(log.read(session.id, options))
        assert.strictEqual(error._tag, "StoreError")
        assert.strictEqual(error.message, "UpdateLog.read: a value did not match its schema")
      }
    })
  )

  it.effect(
    "fails with SessionNotFound, and writes nothing, for a session that does not exist",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const sessionId = yield* ids.sessionId

        const error = yield* Effect.flip(log.append(sessionId, chunk("a")))

        assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId })
        assert.deepStrictEqual(yield* storedUpdates, [])
      })
  )

  it.effect("stores and returns every kind of update unchanged", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const toolCallId = ToolCallId.make("tool_1")
      const planId = PlanId.make("plan_1")
      const requestId = yield* ids.permissionRequestId
      const updates: ReadonlyArray<SessionUpdate> = [
        { sessionUpdate: "state_update", state: "running" },
        { sessionUpdate: "state_update", state: "requires_action" },
        {
          sessionUpdate: "permission_request",
          request: {
            id: requestId,
            sessionId: session.id,
            title: "Run tests?",
            subject: { type: "tool_call", toolCall: { toolCallId, kind: "execute" } },
            options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }]
          }
        },
        { sessionUpdate: "permission_resolved", requestId, outcome: { outcome: "cancelled" } },
        { sessionUpdate: "config_option_update", config: { mode: "default" } },
        { sessionUpdate: "session_info_update", title: "Build", checkout: session.checkout },
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId,
          content: { type: "diff", changes: [{ operation: "add", path: "/a file" }] }
        },
        {
          sessionUpdate: "user_message",
          messageId: yield* ids.userMessageId,
          content: [
            text("hello"),
            {
              type: "resource_link",
              name: "file",
              uri: "file:///repo/file",
              mimeType: "text/plain"
            }
          ]
        },
        { sessionUpdate: "user_message", messageId: yield* ids.userMessageId, content: null },
        chunk("answer"),
        {
          sessionUpdate: "agent_thought_chunk",
          messageId: MessageId.make("msg_2"),
          content: text("thinking")
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId,
          title: "pnpm test",
          kind: "execute",
          status: "in_progress",
          locations: [{ path: "/repo/package.json", line: 3 }],
          rawInput: { command: ["pnpm", "test"], env: null }
        },
        // Null clears a field, which is not the same as leaving it out.
        { sessionUpdate: "tool_call_update", toolCallId, title: null, content: null },
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId,
          content: { type: "content", content: text("ok") }
        },
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId,
            entries: [{ content: "Test", priority: "high", status: "in_progress" }]
          }
        },
        { sessionUpdate: "plan_update", plan: { type: "markdown", planId, content: "# Plan" } },
        {
          sessionUpdate: "usage_update",
          used: 10,
          size: 1000,
          cost: { amount: 0.01, currency: "USD" }
        },
        { sessionUpdate: "usage_update", cost: null },
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Restarted",
          description: "The Agent Manager restarted, so this session may have lost work."
        },
        {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          error: { code: -32603, message: "Agent exited" }
        }
      ]

      const appended = yield* Effect.forEach(updates, (update) => log.append(session.id, update))

      assert.deepStrictEqual(
        appended.map((envelope) => envelope.update),
        updates
      )
      const read = yield* log.read(session.id, { limit: 100 })
      assert.deepStrictEqual(read, appended)
      assert.deepStrictEqual(cursors(read), Arr.range(1, updates.length))
      assert.deepStrictEqual(yield* storedUpdates, [...updates])
    })
  )

  it.effect("keeps an update variant it does not know exactly as it arrived", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      // A variant from a newer protocol, as it would arrive on the wire.
      const wire: Schema.Json = {
        sessionUpdate: "terminal_output",
        terminalId: "term_1",
        data: { text: "$ ls", truncated: false, lines: [1, 2, null] }
      }
      const update = yield* Schema.decodeUnknownEffect(SessionUpdate)(wire)
      assert.strictEqual(update.sessionUpdate, "unknown")

      const appended = yield* log.append(session.id, update)

      assert.deepStrictEqual(appended.update, update)
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [appended])
      // Stored, and sent on again, in its own shape, not wrapped as "unknown".
      assert.deepStrictEqual(yield* storedUpdates, [wire])
      assert.deepStrictEqual(yield* Schema.encodeEffect(SessionUpdate)(appended.update), wire)
    })
  )

  it.effect("rejects invalid updates before they can take a cursor or change state", () =>
    Effect.gen(function* () {
      const log = yield* UpdateLog
      const sessions = yield* SessionStore
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      const invalid: ReadonlyArray<SessionUpdate> = [
        { sessionUpdate: "state_update", state: "running", stopReason: "cancelled" },
        { sessionUpdate: "unknown", raw: { sessionUpdate: "notice" } },
        { sessionUpdate: "notice", severity: "info", title: "" },
        { sessionUpdate: "session_info_update", closedAt: -1 }
      ]
      for (const update of invalid) {
        const error = yield* Effect.flip(log.append(session.id, update))
        assert.strictEqual(error._tag, "StoreError")
      }
      assert.deepStrictEqual(yield* storedUpdates, [])
      assert.deepStrictEqual(yield* sessions.get(session.id), session)
      assert.strictEqual((yield* log.append(session.id, chunk("ok"))).cursor, 1)
    })
  )

  it.effect("sets the session's state from a state_update, and from nothing else", () =>
    Effect.gen(function* () {
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      yield* TestClock.setTime(start)
      const session = yield* seedSession(project.id)

      yield* TestClock.adjust("1 second")
      yield* log.append(session.id, chunk("a"))
      assert.deepStrictEqual(yield* sessions.get(session.id), { ...session, headCursor: 1 })

      yield* log.append(session.id, { sessionUpdate: "state_update", state: "running" })
      assert.deepStrictEqual(yield* sessions.get(session.id), {
        ...session,
        headCursor: 2,
        state: "running",
        updatedAt: start + 1000
      })

      yield* TestClock.adjust("1 second")
      yield* log.append(session.id, { sessionUpdate: "state_update", state: "requires_action" })
      assert.strictEqual((yield* sessions.get(session.id)).state, "requires_action")

      yield* log.append(session.id, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled"
      })
      assert.deepStrictEqual(yield* sessions.get(session.id), {
        ...session,
        headCursor: 4,
        state: "idle",
        updatedAt: start + 2000
      })
    })
  )

  it.effect("rejects empty prompts and invalid keys without consuming a key or cursor", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id: sessionId } = yield* seedSession(project.id)
      const messageId = yield* ids.userMessageId
      for (const idempotencyKey of ["", "x".repeat(256)]) {
        const error = yield* Effect.flip(
          log.appendUserMessage({
            sessionId,
            messageId,
            content: [text("prompt")],
            idempotencyKey
          })
        )
        assert.strictEqual(error._tag, "StoreError")
      }
      const idempotencyKey = "😀".repeat(255)
      const error = yield* Effect.flip(
        log.appendUserMessage({
          sessionId,
          messageId,
          content: [text(""), text("")],
          idempotencyKey
        })
      )
      assert.strictEqual(error._tag, "StoreError")
      assert.deepStrictEqual(yield* storedUpdates, [])
      const result = yield* log.appendUserMessage({
        sessionId,
        messageId,
        content: [text("prompt")],
        idempotencyKey
      })
      assert.isFalse(result.duplicate)
      assert.strictEqual(yield* log.latestCursor(sessionId), 1)
    })
  )

  it.effect("refuses new prompts after closure while keeping accepted keys replayable", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const sessions = yield* SessionStore
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const { id: sessionId } = yield* seedSession(project.id)
      const messageId = yield* ids.userMessageId
      yield* log.appendUserMessage({
        sessionId,
        messageId,
        content: [text("first")],
        idempotencyKey: "k"
      })
      const closed = yield* sessions.close(sessionId)
      assert.strictEqual(closed.headCursor, 1)
      const retry = yield* log.appendUserMessage({
        sessionId,
        messageId: yield* ids.userMessageId,
        content: [text("retry")],
        idempotencyKey: "k"
      })
      assert.deepStrictEqual(retry, { duplicate: true, messageId })
      const next = yield* ids.userMessageId
      const promptError = yield* Effect.flip(
        log.appendUserMessage({
          sessionId,
          messageId: next,
          content: [text("new")]
        })
      )
      const appendError = yield* Effect.flip(
        log.append(sessionId, {
          sessionUpdate: "user_message",
          messageId: next,
          content: [text("new")]
        })
      )
      for (const error of [promptError, appendError]) {
        assert.deepStrictEqual(errorFields(error), { _tag: "SessionClosed", sessionId })
      }
      assert.deepStrictEqual(yield* sessions.get(sessionId), closed)
    })
  )

  it.effect("appends a prompt as a user message", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)
      yield* TestClock.setTime(start)
      const messageId = yield* ids.userMessageId

      const result = yield* log.appendUserMessage({
        sessionId: session.id,
        messageId,
        content: [text("hello")]
      })

      const envelope: SessionUpdateEnvelope = {
        cursor: 1,
        timestamp: start,
        update: { sessionUpdate: "user_message", messageId, content: [text("hello")] }
      }
      assert.deepStrictEqual(result, { duplicate: false, messageId, envelope })
      assert.deepStrictEqual(yield* log.read(session.id, { limit: 10 }), [envelope])
    })
  )

  it.effect(
    "appends a prompt once per idempotency key, and answers a retry with the first id",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        const firstId = yield* ids.userMessageId

        const first = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: firstId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
        assert.isFalse(first.duplicate)
        assert.strictEqual(first.messageId, firstId)

        // The retry mints a new id and may even carry other content.
        const retry = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("hello again")],
          idempotencyKey: "key-1"
        })
        assert.deepStrictEqual(retry, { duplicate: true, messageId: firstId })
        assert.strictEqual(yield* log.latestCursor(session.id), 1)

        // Another key, and no key at all, each insert.
        const otherId = yield* ids.userMessageId
        const other = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: otherId,
          content: [text("next")],
          idempotencyKey: "key-2"
        })
        const unkeyed = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("no key")]
        })
        assert.isFalse(other.duplicate)
        assert.isFalse(unkeyed.duplicate)
        assert.deepStrictEqual(cursors(yield* log.read(session.id, { limit: 10 })), [1, 2, 3])
      })
  )

  it.effect("scopes an idempotency key to its session", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const one = yield* seedSession(project.id)
      const two = yield* seedSession(project.id)
      const oneId = yield* ids.userMessageId
      const twoId = yield* ids.userMessageId

      const inOne = yield* log.appendUserMessage({
        sessionId: one.id,
        messageId: oneId,
        content: [text("hello")],
        idempotencyKey: "key-1"
      })
      const inTwo = yield* log.appendUserMessage({
        sessionId: two.id,
        messageId: twoId,
        content: [text("hello")],
        idempotencyKey: "key-1"
      })

      assert.deepStrictEqual([inOne.duplicate, inOne.messageId], [false, oneId])
      assert.deepStrictEqual([inTwo.duplicate, inTwo.messageId], [false, twoId])
      assert.strictEqual(yield* log.latestCursor(one.id), 1)
      assert.strictEqual(yield* log.latestCursor(two.id), 1)
    })
  )

  it.effect("inserts once when the same keyed prompt arrives many times at once", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const project = yield* seedProject()
      const session = yield* seedSession(project.id)

      const results = yield* interleaved(
        Arr.range(1, 20).map(() =>
          Effect.gen(function* () {
            return yield* log.appendUserMessage({
              sessionId: session.id,
              messageId: yield* ids.userMessageId,
              content: [text("hello")],
              idempotencyKey: "key-1"
            })
          })
        )
      )

      assert.strictEqual(results.filter((result) => !result.duplicate).length, 1)
      assert.strictEqual(new Set(results.map((result) => result.messageId)).size, 1)
      assert.strictEqual(yield* log.latestCursor(session.id), 1)
    })
  )

  it.effect("records no key when the prompt's session does not exist", () =>
    Effect.gen(function* () {
      const ids = yield* IdGenerator
      const log = yield* UpdateLog
      const sql = yield* SqlClient.SqlClient
      const sessionId = yield* ids.sessionId

      const error = yield* Effect.flip(
        log.appendUserMessage({
          sessionId,
          messageId: yield* ids.userMessageId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
      )

      assert.deepStrictEqual(errorFields(error), { _tag: "SessionNotFound", sessionId })
      const keys = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ idempotency_key: Schema.String }),
        execute: () => sql`SELECT idempotency_key FROM prompt_keys`
      })
      assert.deepStrictEqual(yield* keys(undefined), [])
    })
  )
})

layer(NodeServices.layer)("UpdateLog on disk", (it) => {
  it.effect("reopens future updates, nested variants and enum values without rewriting them", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir
      const wire: ReadonlyArray<Schema.Json> = [
        { sessionUpdate: "future_update", body: [null, true, 3] },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool",
          kind: "future",
          status: "queued",
          content: [
            { type: "terminal", id: 1 },
            { type: "content", content: { type: "audio", bytes: [1, 2] } }
          ]
        },
        { sessionUpdate: "plan_update", plan: { type: "graph", nodes: [] } },
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "plan",
            entries: [{ content: "", priority: "urgent", status: "blocked" }]
          }
        },
        { sessionUpdate: "notice", severity: "trace", title: "Done" },
        { sessionUpdate: "state_update", state: "idle", stopReason: "timeout" },
        { sessionUpdate: "state_update", state: "paused" }
      ]
      const updates = yield* Schema.decodeUnknownEffect(Schema.Array(SessionUpdate))(wire)
      const sessionId = yield* Effect.gen(function* () {
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        for (const update of updates) yield* log.append(session.id, update)
        return session.id
      }).pipe(Effect.provide(storesAt(dataDir)))

      yield* Effect.gen(function* () {
        const sessions = yield* SessionStore
        const log = yield* UpdateLog
        const session = yield* sessions.get(sessionId)
        assert.strictEqual(session.state, "paused")
        assert.strictEqual(session.headCursor, wire.length)
        assert.deepStrictEqual(yield* storedUpdates, wire)
        const page = yield* log.read(sessionId, { limit: wire.length })
        assert.deepStrictEqual(
          page.map(({ update }) => update),
          updates
        )
        const encoded = yield* Schema.encodeEffect(Schema.Array(SessionUpdate))(
          page.map(({ update }) => update)
        )
        assert.deepStrictEqual(encoded, wire)
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )

  it.effect("keeps the transcript and its keys, and carries on counting, after reopening", () =>
    Effect.gen(function* () {
      const dataDir = yield* tempDataDir

      const before = yield* Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const project = yield* seedProject()
        const session = yield* seedSession(project.id)
        const prompt = yield* log.appendUserMessage({
          sessionId: session.id,
          messageId: yield* ids.userMessageId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
        yield* log.append(session.id, { sessionUpdate: "state_update", state: "running" })
        yield* log.append(session.id, chunk("answer"))
        return {
          session,
          messageId: prompt.messageId,
          transcript: yield* log.read(session.id, { limit: 10 })
        }
      }).pipe(Effect.provide(storesAt(dataDir)))
      assert.deepStrictEqual(cursors(before.transcript), [1, 2, 3])

      yield* Effect.gen(function* () {
        const ids = yield* IdGenerator
        const log = yield* UpdateLog
        const sessionId = before.session.id
        assert.deepStrictEqual(yield* log.read(sessionId, { limit: 10 }), before.transcript)
        assert.strictEqual(yield* log.latestCursor(sessionId), 3)

        // The retry of a prompt the last process accepted is still a retry.
        const retry = yield* log.appendUserMessage({
          sessionId,
          messageId: yield* ids.userMessageId,
          content: [text("hello")],
          idempotencyKey: "key-1"
        })
        assert.deepStrictEqual(retry, { duplicate: true, messageId: before.messageId })

        const next = yield* log.append(sessionId, chunk("more"))
        assert.strictEqual(next.cursor, 4)
      }).pipe(Effect.provide(storesAt(dataDir)))
    })
  )
})
